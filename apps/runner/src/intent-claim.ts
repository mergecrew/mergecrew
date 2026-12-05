import { QUEUED_TASK_ORDER, withTenant } from '@mergecrew/db';
import type { Logger } from 'pino';
import type { Eventlog } from '@mergecrew/eventlog';
import {
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  parseIssueSourceKey,
  runTaskColumns,
} from '@mergecrew/domain';

export interface ClaimedIntent {
  id: string;
  body: string;
  submittedByUserId: string | null;
  sourceKey: string | null;
  contextPaths: string[];
}

const INTENT_SELECT = {
  id: true,
  body: true,
  submittedByUserId: true,
  sourceKey: true,
  contextPaths: true,
} as const;

/**
 * Take a queued intent for this run: `queued → picked_up` with
 * `pickedUpRunId = runId`. The task saved on the run when it started
 * (`daily_runs.task_intent_id`: the task a "Run now" was clicked on, or
 * the next queued one) is taken first while it's still queued;
 * otherwise the next queued intent in run order (`QUEUED_TASK_ORDER`:
 * the tracker's priority order, then oldest first). The flip is conditional on the
 * row still being queued, so a task cancelled from the UI (or taken by
 * a parallel run) between the read and the write is never picked up;
 * the next queued one is tried instead. Returns null when nothing is
 * queued.
 *
 * The run's saved task follows the claim: it's set to the claimed task
 * unless the run already picked up its task earlier, and cleared when
 * the saved task can no longer be claimed and nothing else is queued.
 */
export async function claimQueuedIntent(
  organizationId: string,
  projectId: string,
  runId: string,
): Promise<ClaimedIntent | null> {
  const run = await withTenant(organizationId, (tx) =>
    tx.dailyRun.findUnique({ where: { id: runId }, select: { taskIntentId: true } }),
  );
  let preferred = run?.taskIntentId ?? null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const intent =
      (preferred
        ? await withTenant(organizationId, (tx) =>
            tx.intentInboxItem.findFirst({
              where: { id: preferred!, projectId, status: INTENT_STATUS_QUEUED },
              select: INTENT_SELECT,
            }),
          )
        : null) ??
      (await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findFirst({
          where: { projectId, status: INTENT_STATUS_QUEUED },
          orderBy: QUEUED_TASK_ORDER,
          select: INTENT_SELECT,
        }),
      ));
    preferred = null;
    if (!intent) break;
    const flipped = await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.updateMany({
        where: { id: intent.id, status: INTENT_STATUS_QUEUED },
        data: { status: INTENT_STATUS_PICKED_UP, pickedUpRunId: runId },
      }),
    );
    if (flipped.count === 1) {
      await recordClaimedRunTask(organizationId, runId, run?.taskIntentId ?? null, intent);
      return { ...intent, contextPaths: intent.contextPaths ?? [] };
    }
  }
  await releaseUnclaimedRunTask(organizationId, runId);
  return null;
}

/** The task this run already picked up (its first, if several), or null. */
export async function runPickedUpTask(
  organizationId: string,
  projectId: string,
  runId: string,
): Promise<ClaimedIntent | null> {
  const mine = await withTenant(organizationId, (tx) =>
    tx.intentInboxItem.findFirst({
      where: { projectId, pickedUpRunId: runId },
      orderBy: { createdAt: 'asc' },
      select: INTENT_SELECT,
    }),
  );
  return mine ? { ...mine, contextPaths: mine.contextPaths ?? [] } : null;
}

/**
 * The task this run works on: the one it already picked up (a Coder
 * loop-back round), else a fresh claim (`claimQueuedIntent`), with
 * `onClaimed` called only for a fresh claim. Null when nothing is left.
 */
export async function takeRunTask(
  organizationId: string,
  projectId: string,
  runId: string,
  onClaimed?: (intent: ClaimedIntent) => Promise<unknown>,
): Promise<ClaimedIntent | null> {
  const mine = await runPickedUpTask(organizationId, projectId, runId);
  if (mine) return mine;
  const claimed = await claimQueuedIntent(organizationId, projectId, runId);
  if (claimed) await onClaimed?.(claimed);
  return claimed;
}

/** Point the run's saved task at the task it just claimed. */
async function recordClaimedRunTask(
  organizationId: string,
  runId: string,
  savedIntentId: string | null,
  intent: { id: string; body: string },
): Promise<void> {
  if (savedIntentId === intent.id) return;
  if (savedIntentId) {
    // The run already picked up its saved task earlier (a second
    // Planner / PM step in the same run): that stays the run's task.
    const earlier = await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.count({ where: { id: savedIntentId, pickedUpRunId: runId } }),
    );
    if (earlier > 0) return;
  }
  await withTenant(organizationId, (tx) =>
    tx.dailyRun.update({ where: { id: runId }, data: runTaskColumns(intent) }),
  );
}

/**
 * The run starts with no task to claim: if a task was saved on it at
 * start but was since cancelled or taken by another run, the run isn't
 * working on it, so its title and goal are cleared.
 */
export async function releaseUnclaimedRunTask(organizationId: string, runId: string): Promise<void> {
  const run = await withTenant(organizationId, (tx) =>
    tx.dailyRun.findUnique({ where: { id: runId }, select: { taskIntentId: true } }),
  );
  if (!run?.taskIntentId) return;
  const ours = await withTenant(organizationId, (tx) =>
    tx.intentInboxItem.count({ where: { id: run.taskIntentId!, pickedUpRunId: runId } }),
  );
  if (ours > 0) return;
  await withTenant(organizationId, (tx) =>
    tx.dailyRun.updateMany({
      where: { id: runId, taskIntentId: run.taskIntentId },
      data: { taskTitle: null, taskGoal: null, taskIntentId: null },
    }),
  );
}

/**
 * The instruction line that tells the Planner / PM to read the picked
 * context before planning. Empty when the task has no context paths.
 */
export function contextPathsInstruction(contextPaths: string[]): string {
  if (contextPaths.length === 0) return '';
  return (
    ' Before planning, read the repository context the submitter picked (listed in `contextPaths`):' +
    ' read each file with repo.read_file; for a folder (path ending in "/"), list it with' +
    ' repo.list_paths and read the files that matter for the task. Treat this context as the' +
    " source of truth for the task's requirements. If a path no longer exists, say so in the plan" +
    ' and carry on.'
  );
}

/**
 * A run just claimed a task that came from a GitHub issue: emit
 * `TASK_CLAIMED` so the orchestrator comments on the issue (once per run)
 * with a link to the run. Other tasks emit nothing. Never fails the step.
 */
export async function announceIssueClaim(opts: {
  intent: Pick<ClaimedIntent, 'id' | 'sourceKey'>;
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  eventlog: Pick<Eventlog, 'emit'>;
  logger: Pick<Logger, 'warn'>;
}): Promise<boolean> {
  const issue = parseIssueSourceKey(opts.intent.sourceKey);
  if (!issue) return false;
  try {
    await opts.eventlog.emit({
      organizationId: opts.organizationId,
      projectId: opts.projectId,
      dailyRunId: opts.runId,
      workflowRunId: opts.workflowRunId,
      agentStepId: opts.stepId,
      type: 'TASK_CLAIMED',
      actor: { kind: 'system' },
      payload: { intentId: opts.intent.id, issueNumber: issue.number },
    });
    return true;
  } catch (err) {
    opts.logger.warn({ err: (err as Error)?.message, intentId: opts.intent.id }, 'task-claimed event failed');
    return false;
  }
}
