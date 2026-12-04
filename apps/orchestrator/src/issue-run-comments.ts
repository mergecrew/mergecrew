import type { Logger } from 'pino';
import { withTenant } from '@mergecrew/db';
import type { RawGitHubIssue } from '@mergecrew/adapters-tracker';
import {
  CANCEL_REASON_ISSUE_CLAIMED,
  CANCEL_REASON_ISSUE_CLOSED,
  HELD_LABEL_STATES,
  INTENT_STATUS_CANCELLED,
  INTENT_STATUS_PICKED_UP,
  issueClaimedElsewhere,
  parseIssueSourceKey,
  runDryRunOf,
  type IssueLabelState,
} from '@mergecrew/domain';
import { issuesClientFor, loadIssueSyncTarget, type IssueSyncTarget } from './github-issue-client.js';
import { TERMINAL_STATUSES } from './run-outcome.js';

/**
 * Run ↔ issue: the claim label and the run comment.
 *
 * When a run picks up a task that came from a GitHub issue, mergecrew
 * first re-reads the issue. If it was closed, or someone else took it in
 * the meantime (it has an assignee, or another run or project put the
 * in-progress label on it), the run is cancelled and the issue is left
 * as it is. Otherwise the in-progress label (default
 * `mergecrew:in-progress`) goes on the issue, so people, other agents and
 * other mergecrew projects can see it is taken, and mergecrew comments on
 * it once with a link to the run.
 *
 * When the run ends:
 *   - failed or cancelled: the label comes off and the same comment is
 *     edited to say so;
 *   - finished with a pull request (whose body says `Closes #<n>`): the
 *     label stays until the PR merges and closes the issue;
 *   - finished without one (e.g. plan-only): the label comes off.
 *
 * A dry run leaves the issue alone: the re-check still runs (it only
 * reads the issue, and a taken or closed issue still cancels the run),
 * but no label is added and no comment is posted.
 *
 * Driven by `TASK_CLAIMED`, `RUN_COMPLETED`, `RUN_FAILED` and
 * `RUN_CANCELLED` events (the eventlog fanout enqueues a `run-comments`
 * job), serialized on the `github.issues` queue. Idempotent: the comment
 * id, what it last said, and what the run did with the label are stored
 * on the task row, so a replayed event changes nothing.
 */

export type RunCommentState = 'started' | 'failed' | 'cancelled';

/** Events that can change a run's issue comment or claim label. */
export const RUN_COMMENT_EVENTS = new Set(['TASK_CLAIMED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED']);

/** What the comment should say for a run in this status. */
export function desiredCommentState(runStatus: string): RunCommentState {
  if (runStatus === 'failed') return 'failed';
  if (runStatus === 'cancelled') return 'cancelled';
  return 'started';
}

export type RunCommentPlan = { kind: 'none' } | { kind: 'create' } | { kind: 'edit'; commentId: string };

/**
 * Post, edit or leave the comment. Never goes back from an outcome to
 * "started", and never posts a second comment while one exists.
 */
export function planRunComment(
  stored: { commentId: string | null; state: string | null },
  desired: RunCommentState,
): RunCommentPlan {
  if (stored.state === desired) return { kind: 'none' };
  if (desired === 'started' && (stored.state === 'failed' || stored.state === 'cancelled')) return { kind: 'none' };
  return stored.commentId ? { kind: 'edit', commentId: stored.commentId } : { kind: 'create' };
}

/**
 * What to do with the in-progress label for one task of a run.
 *
 * - `check`: the run just claimed the task; re-read the issue and add
 *   the label only if it's still open and nobody else took it.
 * - `add`: the check already passed (a replayed event); add the label.
 * - `keep`: the run finished with a PR that closes the issue; the label
 *   stays (`add` when it never made it onto the issue).
 * - `remove`: the run ended any other way.
 *
 * `stored` is what this run already did with the label (null when the
 * label state belongs to another run, or to none).
 */
export type ClaimLabelPlan =
  | { kind: 'none' }
  | { kind: 'check' }
  | { kind: 'add' }
  | { kind: 'keep'; add: boolean }
  | { kind: 'remove' };

export function planClaimLabel(stored: string | null, runStatus: string, openedPr: boolean): ClaimLabelPlan {
  if (stored === 'skipped' || stored === 'removed' || stored === 'kept') return { kind: 'none' };
  if (!TERMINAL_STATUSES.includes(runStatus)) {
    if (stored === null) return { kind: 'check' };
    if (stored === 'checked') return { kind: 'add' };
    return { kind: 'none' };
  }
  // The run ended before it ever labelled the issue: nothing to undo.
  if (stored === null) return { kind: 'none' };
  if (runStatus === 'done' && openedPr) return { kind: 'keep', add: stored === 'checked' };
  return { kind: 'remove' };
}

/** Why the claim re-check refuses the issue, or null when the run may have it. */
export function claimConflict(
  issue: RawGitHubIssue | null,
  inProgressLabel: string,
  heldHere: boolean,
): typeof CANCEL_REASON_ISSUE_CLOSED | typeof CANCEL_REASON_ISSUE_CLAIMED | null {
  if (!issue || (issue.state ?? 'open') !== 'open') return CANCEL_REASON_ISSUE_CLOSED;
  return issueClaimedElsewhere(issue, inProgressLabel, heldHere) ? CANCEL_REASON_ISSUE_CLAIMED : null;
}

/** The comment text. Product-level only: no failure details, hosts or ids beyond the run link. */
export function runCommentBody(opts: {
  runId: string;
  state: RunCommentState;
  runUrl: string | null;
  approvalLabel: string;
}): string {
  const run = opts.runUrl ? `[mergecrew run](${opts.runUrl})` : 'mergecrew run';
  const again = `To queue it for another run, remove the \`${opts.approvalLabel}\` label and add it again.`;
  const text =
    opts.state === 'started'
      ? `A ${run} picked up this issue and is working on it. If it opens a pull request, merging it closes this issue.`
      : opts.state === 'failed'
        ? `The ${run} that picked up this issue failed before finishing. ${again}`
        : `The ${run} that picked up this issue was cancelled. ${again}`;
  return `<!-- mergecrew:run:${opts.runId} -->\n${text}`;
}

/** Link to the run page, when the server knows its public web address. */
export function runPageUrl(
  base: string | undefined,
  orgSlug: string,
  projectSlug: string,
  runId: string,
): string | null {
  const b = (base ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(b)) return null;
  return `${b}/orgs/${encodeURIComponent(orgSlug)}/projects/${encodeURIComponent(projectSlug)}/runs/${runId}`;
}

// ─── Sync ───────────────────────────────────────────────────────────────

export interface RunIssueTask {
  id: string;
  sourceKey: string | null;
  /** The run that has the task now (null when a plan-only run handed it back). */
  pickedUpRunId: string | null;
  issueCommentId: string | null;
  issueCommentState: string | null;
  issueLabelState: string | null;
  issueLabelRunId: string | null;
}

export interface RunInfo {
  status: string;
  projectId: string;
  orgSlug: string;
  projectSlug: string;
  /** The run opened a (non dry-run) pull request; its body closes the run's issues. */
  openedPr: boolean;
  /** The run is a dry run: nothing is written to the issue. */
  dryRun: boolean;
}

export interface RunCommentStore {
  loadRun(runId: string): Promise<RunInfo | null>;
  /** Issue-backed tasks the run picked up, or whose label it put on. */
  issueTasks(runId: string): Promise<RunIssueTask[]>;
  save(taskId: string, commentId: string, state: RunCommentState): Promise<void>;
  saveLabel(taskId: string, runId: string, state: IssueLabelState): Promise<void>;
  /** Another task of this project for the same issue holds the in-progress label. */
  labelHeldByProject(projectId: string, sourceKey: string, exceptTaskId: string): Promise<boolean>;
  /**
   * The run's task can't be worked on (issue closed or taken): cancel it
   * with a reason the issue sync owns, so it is queued again by itself
   * once the issue is free.
   */
  releaseTask(taskId: string, runId: string, reason: string): Promise<void>;
}

export interface RunCommentClient {
  postComment(number: number, body: string): Promise<{ id: number }>;
  editComment(commentId: number, body: string): Promise<void>;
  getIssueRaw(number: number): Promise<RawGitHubIssue | null>;
  addLabel(number: number, label: string): Promise<void>;
  removeLabel(number: number, label: string): Promise<void>;
}

export function prismaRunCommentStore(organizationId: string): RunCommentStore {
  return {
    async loadRun(runId) {
      const run = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findFirst({
          where: { id: runId, organizationId },
          select: {
            status: true,
            projectId: true,
            metadata: true,
            project: {
              select: { slug: true, dryRun: true, organization: { select: { slug: true } } },
            },
            changesets: {
              where: { prNumber: { not: null }, isDryRun: false },
              select: { id: true },
              take: 1,
            },
          },
        }),
      );
      if (!run) return null;
      return {
        status: run.status,
        projectId: run.projectId,
        orgSlug: run.project.organization.slug,
        projectSlug: run.project.slug,
        openedPr: run.changesets.length > 0,
        dryRun: runDryRunOf(run.metadata) ?? run.project.dryRun,
      };
    },
    async issueTasks(runId) {
      return withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findMany({
          where: {
            sourceKey: { startsWith: 'github:issue:' },
            OR: [{ pickedUpRunId: runId }, { issueLabelRunId: runId }],
          },
          select: {
            id: true,
            sourceKey: true,
            pickedUpRunId: true,
            issueCommentId: true,
            issueCommentState: true,
            issueLabelState: true,
            issueLabelRunId: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
      );
    },
    async save(taskId, commentId, state) {
      await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.update({
          where: { id: taskId },
          data: { issueCommentId: commentId, issueCommentState: state },
        }),
      );
    },
    async saveLabel(taskId, runId, state) {
      await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.update({
          where: { id: taskId },
          data: { issueLabelState: state, issueLabelRunId: runId },
        }),
      );
    },
    async labelHeldByProject(projectId, sourceKey, exceptTaskId) {
      const n = await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.count({
          where: {
            projectId,
            sourceKey,
            id: { not: exceptTaskId },
            issueLabelState: { in: [...HELD_LABEL_STATES] },
          },
        }),
      );
      return n > 0;
    },
    async releaseTask(taskId, runId, reason) {
      await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.updateMany({
          where: { id: taskId, pickedUpRunId: runId, status: INTENT_STATUS_PICKED_UP },
          data: { status: INTENT_STATUS_CANCELLED, cancelReason: reason },
        }),
      );
    },
  };
}

export interface RunCommentDeps {
  logger: Logger;
  webBaseUrl?: string;
  store?: RunCommentStore;
  loadTarget?: (organizationId: string, projectId: string) => Promise<IssueSyncTarget | null>;
  clientFor?: (target: IssueSyncTarget) => Promise<RunCommentClient | null>;
  /** Cancel a run that is still going (the orchestrator's system cancel). */
  cancelRun?: (args: {
    organizationId: string;
    projectId: string;
    runId: string;
    reason: typeof CANCEL_REASON_ISSUE_CLOSED | typeof CANCEL_REASON_ISSUE_CLAIMED;
  }) => Promise<boolean>;
}

export interface RunIssueResult {
  taskId: string;
  plan: RunCommentPlan['kind'];
  label?: ClaimLabelPlan['kind'] | 'conflict' | 'dry_run';
}

/**
 * Bring the claim label and comment of one run's issues in line with the
 * run's status. Returns what was done per task, for logs and tests.
 */
export async function syncRunIssueComments(
  data: { organizationId?: string; runId?: string },
  deps: RunCommentDeps,
): Promise<RunIssueResult[]> {
  const { organizationId, runId } = data;
  if (!organizationId || !runId) return [];
  const store = deps.store ?? prismaRunCommentStore(organizationId);
  const tasks = await store.issueTasks(runId);
  if (tasks.length === 0) return [];
  const run = await store.loadRun(runId);
  if (!run) return [];
  const target = await (deps.loadTarget ?? loadIssueSyncTarget)(organizationId, run.projectId);
  if (!target) return [];

  const label = target.settings.inProgressLabel;
  const desired = desiredCommentState(run.status);
  const runUrl = runPageUrl(deps.webBaseUrl ?? process.env.WEB_BASE_URL, run.orgSlug, run.projectSlug, runId);
  const body = runCommentBody({ runId, state: desired, runUrl, approvalLabel: target.settings.approvalLabel });
  let client: RunCommentClient | null | undefined;
  const getClient = async (): Promise<RunCommentClient | null> => {
    if (client === undefined) client = await (deps.clientFor ?? issuesClientFor)(target);
    if (!client) deps.logger.warn({ runId }, 'issue claim: GitHub App not configured; skipping');
    return client;
  };
  const out: RunIssueResult[] = [];

  for (const task of tasks) {
    const issue = parseIssueSourceKey(task.sourceKey);
    // Only issues on the project's connected repo (the token's only repo).
    if (!issue || issue.repoFullName.toLowerCase() !== target.repoFullName.toLowerCase()) continue;
    const pickedHere = task.pickedUpRunId === runId;
    const storedLabel = task.issueLabelRunId === runId ? task.issueLabelState : null;
    // A task handed back to the queue (plan-only) only needs its label
    // undone; a run that gave the issue up never touches it again.
    const labelPlan = planClaimLabel(storedLabel, run.status, run.openedPr);
    const result: RunIssueResult = { taskId: task.id, plan: 'none', label: labelPlan.kind };
    out.push(result);

    if (labelPlan.kind === 'check') {
      if (!pickedHere) continue;
      if (!(await getClient())) return out;
      const now = await client!.getIssueRaw(issue.number);
      const held = await store.labelHeldByProject(run.projectId, task.sourceKey!, task.id);
      const conflict = claimConflict(now, label, held);
      if (conflict) {
        // Taken or closed: leave the issue untouched and stop the run
        // before it spends more. The task is cancelled with a reason the
        // issue sync owns, so it is queued again once the issue is free.
        await store.saveLabel(task.id, runId, 'skipped');
        await store.releaseTask(task.id, runId, conflict);
        const cancelled = deps.cancelRun
          ? await deps.cancelRun({ organizationId, projectId: run.projectId, runId, reason: conflict })
          : false;
        result.label = 'conflict';
        deps.logger.info({ runId, issue: issue.number, reason: conflict, cancelled }, 'issue claim: issue not available');
        return out;
      }
      if (run.dryRun) {
        // Dry run: the issue stays as it is. `skipped` means this run
        // never labels or comments on it, now or when it ends.
        await store.saveLabel(task.id, runId, 'skipped');
        result.label = 'dry_run';
        deps.logger.info(
          { runId, issue: issue.number },
          'issue claim: dry run; issue left unchanged',
        );
        continue;
      }
      await store.saveLabel(task.id, runId, 'checked');
      await client!.addLabel(issue.number, label);
      await store.saveLabel(task.id, runId, 'added');
    } else if (labelPlan.kind === 'add' && !run.dryRun) {
      if (!(await getClient())) return out;
      await client!.addLabel(issue.number, label);
      await store.saveLabel(task.id, runId, 'added');
    } else if (labelPlan.kind === 'keep') {
      if (labelPlan.add && !run.dryRun) {
        if (!(await getClient())) return out;
        await client!.addLabel(issue.number, label);
      }
      await store.saveLabel(task.id, runId, 'kept');
    } else if (labelPlan.kind === 'remove') {
      if (!(await getClient())) return out;
      await client!.removeLabel(issue.number, label);
      await store.saveLabel(task.id, runId, 'removed');
    }

    // The comment belongs to the run that has the task; a run that found
    // the issue taken, or a dry run, never comments. (A dry run may still
    // take off a label it put on before it was recorded as a dry run.)
    if (!pickedHere || storedLabel === 'skipped' || run.dryRun) continue;
    const plan = planRunComment({ commentId: task.issueCommentId, state: task.issueCommentState }, desired);
    result.plan = plan.kind;
    if (plan.kind === 'none') continue;
    if (!(await getClient())) return out;
    let commentId: string;
    if (plan.kind === 'edit') {
      try {
        await client!.editComment(Number(plan.commentId), body);
        commentId = plan.commentId;
      } catch (err) {
        // Someone deleted the comment: post a fresh one rather than none.
        if ((err as { status?: number } | null)?.status !== 404) throw err;
        commentId = String((await client!.postComment(issue.number, body)).id);
      }
    } else {
      commentId = String((await client!.postComment(issue.number, body)).id);
    }
    await store.save(task.id, commentId, desired);
    deps.logger.info({ runId, issue: issue.number, state: desired, action: plan.kind }, 'issue comment: updated');
  }
  return out;
}
