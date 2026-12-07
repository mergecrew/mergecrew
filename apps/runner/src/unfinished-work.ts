import type { Logger } from 'pino';
import { withTenant } from '@mergecrew/db';
import type { Eventlog } from '@mergecrew/eventlog';
import {
  assertValidBranchName,
  gitCommitAll,
  gitEnsureRunBranch,
  gitStageAllAndList,
  runGit,
} from '@mergecrew/adapters-vcs';
import {
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  TOOL_CALL_LIMIT_FAILURE_REASON,
  UNFINISHED_APPROVAL_REASON,
  continuationInput,
  continuationInstruction,
  parseUnfinishedDetails,
  planUnfinishedNext,
  trimNotes,
  unfinishedHandBackText,
  type UnfinishedDetails,
  type UnfinishedNext,
  type UnfinishedStop,
} from '@mergecrew/domain';

/**
 * Runner side of unfinished work (see `@mergecrew/domain`
 * unfinished-work.ts): the WIP commit when a code-writing step runs out
 * of turns, the approval request that holds its draft pull request, the
 * task going back to the queue (or to the owner), and the next run
 * taking the work over.
 */

/** Author of the WIP commit: the same identity as the agents' own commits. */
export function agentCommitAuthor(organizationId: string): {
  authorName: string;
  authorEmail: string;
} {
  return { authorName: 'Mergecrew Bot', authorEmail: `mergecrew@${organizationId}.mergecrew.dev` };
}

/**
 * Commit everything the step left uncommitted in the workspace, on the
 * run's `mergecrew/` branch (safe-git: no hooks, no signing, staged
 * paths checked by `guardStagedPaths`). Returns null when the workspace
 * is clean.
 */
export async function commitUnfinishedWork(opts: {
  workspacePath: string;
  runBranch: string;
  organizationId: string;
  message: string;
  guardStagedPaths?: (paths: string[]) => void | Promise<void>;
}): Promise<{ sha: string; branch: string; paths: string[] } | null> {
  const branch = await gitEnsureRunBranch(opts.workspacePath, opts.runBranch);
  const staged = await gitStageAllAndList(opts.workspacePath);
  if (staged.length === 0) return null;
  const sha = await gitCommitAll(opts.workspacePath, {
    message: opts.message,
    ...agentCommitAuthor(opts.organizationId),
    guardStagedPaths: opts.guardStagedPaths,
  });
  return { sha, branch, paths: staged };
}

/** The workspace has changes (tracked or untracked, not ignored) that aren't committed. */
export async function hasUncommittedWork(workspacePath: string): Promise<boolean> {
  const r = await runGit(['status', '--porcelain', '--untracked-files=all'], {
    cwd: workspacePath,
  });
  return r.stdout.trim() !== '';
}

/**
 * A completed step whose model ran out of tool calls and answered in the
 * grace turn (`toolCallLimitReached`). A code-writing step that left
 * work uncommitted didn't finish: it is turned into the tool-call-limit
 * failure, so its work is saved and continued like any step that ran
 * out. Its final answer stays the last thing in the transcript (the
 * notes the next run gets). Returns whether the outcome was changed.
 */
export async function failOnUncommittedToolCallLimit(
  outcome: { kind: string; reason?: string; toolCallLimitReached?: boolean },
  writesCode: boolean,
  workspacePath: string,
): Promise<boolean> {
  if (outcome.kind !== 'completed' || !outcome.toolCallLimitReached || !writesCode) return false;
  if (!(await hasUncommittedWork(workspacePath))) return false;
  outcome.kind = 'failed';
  outcome.reason = TOOL_CALL_LIMIT_FAILURE_REASON;
  return true;
}

/** Text of a serialized transcript message (string or content blocks). */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) =>
      typeof c === 'string'
        ? c
        : c && typeof c === 'object' && (c as { type?: unknown }).type === 'text'
          ? String((c as { text?: unknown }).text ?? '')
          : '',
    )
    .filter(Boolean)
    .join('\n');
}

/** The last thing the agent said in a step's transcript, trimmed ('' when it said nothing). */
export function lastAgentNotes(transcript: readonly unknown[] | undefined): string {
  for (const m of [...(transcript ?? [])].reverse()) {
    if (!m || typeof m !== 'object') continue;
    const type = (m as { type?: unknown }).type;
    if (type !== 'ai') continue;
    const text = messageText((m as { content?: unknown }).content).trim();
    if (text) return trimNotes(text);
  }
  return '';
}

/** What a save records about the step that ran out. */
export interface UnfinishedSave {
  stop: UnfinishedStop;
  agentKind: string;
  stepId: string;
  summary: string;
  notes: string;
}

/**
 * Hold an unfinished changeset whose draft PR is open: an `unfinished`
 * approval request keeps auto-merge off it, and its details are the
 * continuation record. A changeset already held gets its record updated
 * (one more save); otherwise a new request is created, counting the
 * saves of earlier (resolved) ones.
 */
export async function holdUnfinishedChangeset(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  cs: { id: string; branch: string };
  prNumber: number;
  prUrl: string | null;
  save: UnfinishedSave;
  eventlog: Pick<Eventlog, 'emit'>;
  logger: Pick<Logger, 'info'>;
}): Promise<UnfinishedDetails> {
  const { organizationId, projectId, runId, workflowRunId, cs, prNumber, prUrl, save } = opts;
  const [task, earlier] = await Promise.all([
    withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: { projectId, pickedUpRunId: runId, status: INTENT_STATUS_PICKED_UP },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      }),
    ),
    withTenant(organizationId, (tx) =>
      tx.approvalRequest.findMany({
        where: { changesetId: cs.id, reason: UNFINISHED_APPROVAL_REASON },
        orderBy: { createdAt: 'desc' },
        select: { id: true, resolvedAt: true, details: true },
      }),
    ),
  ]);
  const open = earlier.find((a) => a.resolvedAt == null);
  const last = parseUnfinishedDetails(earlier[0]?.details);
  const details: UnfinishedDetails = {
    intentId: task?.id ?? last?.intentId ?? null,
    branch: cs.branch,
    saves: (last?.saves ?? 0) + 1,
    stop: save.stop,
    agentKind: save.agentKind,
    runId,
    stepId: save.stepId,
    summary: save.summary,
    notes: save.notes,
    prNumber,
    prUrl,
    resumedRunId: null,
  };
  await withTenant(organizationId, (tx) =>
    open
      ? tx.approvalRequest.update({ where: { id: open.id }, data: { details: details as any } })
      : tx.approvalRequest.create({
          data: {
            organizationId,
            projectId,
            workflowRunId,
            changesetId: cs.id,
            reason: UNFINISHED_APPROVAL_REASON,
            details: details as any,
            requiredRole: 'operator',
          },
        }),
  );
  await opts.eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    changesetId: cs.id,
    type: 'CHANGESET_FLAGGED',
    actor: { kind: 'system' },
    payload: { reason: UNFINISHED_APPROVAL_REASON, held: true, prNumber, saves: details.saves },
  });
  opts.logger.info(
    { changesetId: cs.id, prNumber, saves: details.saves },
    'unfinished: draft PR held for approval; auto-merge stays off it',
  );
  return details;
}

/**
 * A later run finished the work: the `unfinished` hold comes off (the
 * changeset goes through review and auto-merge like any other).
 * Returns true when a hold was resolved.
 */
export async function resolveUnfinishedHold(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  changesetId: string;
  eventlog: Pick<Eventlog, 'emit'>;
}): Promise<boolean> {
  const { organizationId, projectId, runId, workflowRunId, changesetId } = opts;
  const r = await withTenant(organizationId, (tx) =>
    tx.approvalRequest.updateMany({
      where: { changesetId, reason: UNFINISHED_APPROVAL_REASON, resolvedAt: null },
      data: { resolvedAt: new Date(), resolution: 'approve' },
    }),
  );
  if (r.count === 0) return false;
  await opts.eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    changesetId,
    type: 'CHANGESET_FLAGGED',
    actor: { kind: 'system' },
    payload: { reason: UNFINISHED_APPROVAL_REASON, held: false, finished: true },
  });
  return true;
}

/**
 * After the run's unfinished work was saved (and its draft PR held):
 * queue the task again so the next run continues it, or, past
 * `MAX_CONTINUATIONS`, hand it back to the owner (`PLAN_GAP_REPORTED`,
 * which the issue comment quotes). Emits `UNFINISHED_WORK_SAVED`.
 */
export async function afterUnfinishedSave(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentKind: string;
  stop: UnfinishedStop;
  commit: { sha: string; branch: string } | null;
  eventlog: Pick<Eventlog, 'emit'>;
  logger: Pick<Logger, 'info' | 'warn'>;
}): Promise<UnfinishedNext> {
  const { organizationId, projectId, runId, workflowRunId, stepId } = opts;
  const hold = await withTenant(organizationId, (tx) =>
    tx.approvalRequest.findFirst({
      where: {
        reason: UNFINISHED_APPROVAL_REASON,
        resolvedAt: null,
        changeset: { is: { dailyRunId: runId } },
        details: { path: ['runId'], equals: runId },
      },
      orderBy: { createdAt: 'desc' },
      select: { details: true, changesetId: true },
    }),
  );
  const details = parseUnfinishedDetails(hold?.details);
  const base = {
    agentKind: opts.agentKind,
    stop: opts.stop,
    sha: opts.commit?.sha ?? null,
    branch: details?.branch ?? opts.commit?.branch ?? null,
  };
  const emit = (payload: Record<string, unknown>) =>
    opts.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      changesetId: hold?.changesetId ?? null,
      type: 'UNFINISHED_WORK_SAVED',
      actor: { kind: 'system' },
      payload: { ...base, ...payload },
    });
  if (!details) {
    // No draft PR (dry run, no connected repo, or a gate blocked the
    // push): the work stays on the changeset, nothing to continue from.
    await emit({ next: 'none', pushed: false });
    return { kind: 'none' };
  }
  const task = details.intentId
    ? await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findFirst({
          where: {
            id: details.intentId!,
            projectId,
            pickedUpRunId: runId,
            status: INTENT_STATUS_PICKED_UP,
          },
          select: { id: true },
        }),
      )
    : null;
  const next = planUnfinishedNext(details.saves, task !== null);
  if (next.kind === 'continue') {
    await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.updateMany({
        where: { id: task!.id, pickedUpRunId: runId, status: INTENT_STATUS_PICKED_UP },
        data: { status: INTENT_STATUS_QUEUED, pickedUpRunId: null },
      }),
    );
    opts.logger.info(
      { runId, intentId: task!.id, continuation: next.continuation },
      'unfinished: task queued again to continue on the same branch',
    );
  } else if (next.kind === 'hand_back') {
    await opts.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'PLAN_GAP_REPORTED',
      actor: { kind: 'system' },
      payload: {
        agentKind: opts.agentKind,
        text: unfinishedHandBackText(details),
        unfinished: true,
        saves: details.saves,
        prNumber: details.prNumber,
      },
    });
    opts.logger.info(
      { runId, intentId: details.intentId, saves: details.saves },
      'unfinished: continuation cap reached; task handed back to the owner',
    );
  }
  await emit({
    next: next.kind,
    saves: details.saves,
    pushed: true,
    prNumber: details.prNumber,
    ...(next.kind === 'continue' ? { continuation: next.continuation } : {}),
  });
  return next;
}

/** Put the workspace on `branch` as fetched from the remote (`refs/remotes/origin/<branch>`). */
export async function checkoutContinuationBranch(
  workspacePath: string,
  branch: string,
): Promise<void> {
  assertValidBranchName(branch);
  await runGit(['checkout', '--no-track', '-B', branch, `refs/remotes/origin/${branch}`], {
    cwd: workspacePath,
  });
}

/**
 * The run just claimed a task whose work an earlier run saved unfinished:
 * fetch and check out that branch, move the changeset (and its open PR)
 * over to this run, and record that this run continues it. Returns the
 * continuation record, or null when there is nothing to continue (or
 * the branch can't be fetched; the run then starts from scratch).
 */
export async function resumeContinuation(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  intentId: string;
  workspacePath: string;
  fetchBranch: (branch: string) => Promise<void>;
  eventlog: Pick<Eventlog, 'emit'>;
  logger: Pick<Logger, 'info' | 'warn'>;
}): Promise<UnfinishedDetails | null> {
  const { organizationId, projectId, runId, workflowRunId, intentId } = opts;
  const hold = await withTenant(organizationId, (tx) =>
    tx.approvalRequest.findFirst({
      where: {
        projectId,
        reason: UNFINISHED_APPROVAL_REASON,
        resolvedAt: null,
        details: { path: ['intentId'], equals: intentId },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        details: true,
        changeset: { select: { id: true, branch: true, dailyRunId: true, prNumber: true } },
      },
    }),
  );
  const details = parseUnfinishedDetails(hold?.details);
  const cs = hold?.changeset;
  if (!hold || !details || !cs || cs.prNumber == null || cs.branch !== details.branch) return null;
  try {
    await opts.fetchBranch(cs.branch);
    await checkoutContinuationBranch(opts.workspacePath, cs.branch);
  } catch (err) {
    opts.logger.warn(
      { runId, intentId, branch: cs.branch, err: (err as Error)?.message ?? err },
      'continuation: could not check out the unfinished branch; starting from scratch',
    );
    return null;
  }
  const fromRunId = cs.dailyRunId;
  const resumed: UnfinishedDetails = { ...details, resumedRunId: runId };
  await withTenant(organizationId, async (tx) => {
    await tx.changeset.update({
      where: { id: cs.id },
      data: { dailyRunId: runId, workflowRunId, updatedAt: new Date() },
    });
    await tx.approvalRequest.update({ where: { id: hold.id }, data: { details: resumed as any } });
  });
  await opts.eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: opts.stepId,
    changesetId: cs.id,
    type: 'CONTINUATION_STARTED',
    actor: { kind: 'system' },
    payload: {
      intentId,
      branch: cs.branch,
      fromRunId,
      attempt: details.saves,
      prNumber: cs.prNumber,
    },
  });
  opts.logger.info(
    { runId, intentId, branch: cs.branch, fromRunId, attempt: details.saves },
    'continuation: continuing unfinished work from a previous run',
  );
  return resumed;
}

/** The unfinished work this run took over (see `resumeContinuation`), or null. */
export async function loadRunContinuation(
  organizationId: string,
  runId: string,
): Promise<UnfinishedDetails | null> {
  const hold = await withTenant(organizationId, (tx) =>
    tx.approvalRequest.findFirst({
      where: {
        reason: UNFINISHED_APPROVAL_REASON,
        resolvedAt: null,
        changeset: { is: { dailyRunId: runId } },
        details: { path: ['resumedRunId'], equals: runId },
      },
      orderBy: { createdAt: 'desc' },
      select: { details: true },
    }),
  );
  return parseUnfinishedDetails(hold?.details);
}

/**
 * `input` with the continuation added: a `continuation` object (branch,
 * diff so far, the previous step's notes) and a sentence on the
 * instruction telling the agent to continue rather than start over.
 */
export function withContinuation<T>(input: T, d: UnfinishedDetails | null): T {
  if (!d || typeof input !== 'object' || input === null) return input;
  const obj = input as Record<string, unknown>;
  const note = continuationInstruction(d);
  return {
    ...obj,
    instruction: typeof obj.instruction === 'string' ? obj.instruction + note : note.trim(),
    continuation: continuationInput(d),
  } as T;
}
