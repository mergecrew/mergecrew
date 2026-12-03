import type { Logger } from 'pino';
import { withTenant } from '@mergecrew/db';
import { parseIssueSourceKey } from '@mergecrew/domain';
import { issuesClientFor, loadIssueSyncTarget, type IssueSyncTarget } from './github-issue-client.js';

/**
 * Run ↔ issue comments. When a run picks up a task that came from a
 * GitHub issue, mergecrew comments on the issue once with a link to the
 * run. If the run then fails or is cancelled, that same comment is
 * edited to say so. At most one comment per run per issue; a run that
 * finishes normally leaves the first comment as is (its PR says
 * `Closes #<n>`).
 *
 * Driven by `TASK_CLAIMED`, `RUN_FAILED` and `RUN_CANCELLED` events (the
 * eventlog fanout enqueues a `run-comments` job), serialized on the
 * `github.issues` queue. Idempotent: the comment id and what it last
 * said are stored on the task row, so a replayed event changes nothing.
 */

export type RunCommentState = 'started' | 'failed' | 'cancelled';

/** Events that can change a run's issue comment. */
export const RUN_COMMENT_EVENTS = new Set(['TASK_CLAIMED', 'RUN_FAILED', 'RUN_CANCELLED']);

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
  issueCommentId: string | null;
  issueCommentState: string | null;
}

export interface RunCommentStore {
  loadRun(runId: string): Promise<{ status: string; projectId: string; orgSlug: string; projectSlug: string } | null>;
  issueTasks(runId: string): Promise<RunIssueTask[]>;
  save(taskId: string, commentId: string, state: RunCommentState): Promise<void>;
}

export interface RunCommentClient {
  postComment(number: number, body: string): Promise<{ id: number }>;
  editComment(commentId: number, body: string): Promise<void>;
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
            project: { select: { slug: true, organization: { select: { slug: true } } } },
          },
        }),
      );
      if (!run) return null;
      return {
        status: run.status,
        projectId: run.projectId,
        orgSlug: run.project.organization.slug,
        projectSlug: run.project.slug,
      };
    },
    async issueTasks(runId) {
      return withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findMany({
          where: { pickedUpRunId: runId, sourceKey: { startsWith: 'github:issue:' } },
          select: { id: true, sourceKey: true, issueCommentId: true, issueCommentState: true },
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
  };
}

export interface RunCommentDeps {
  logger: Logger;
  webBaseUrl?: string;
  store?: RunCommentStore;
  loadTarget?: (organizationId: string, projectId: string) => Promise<IssueSyncTarget | null>;
  clientFor?: (target: IssueSyncTarget) => Promise<RunCommentClient | null>;
}

/**
 * Bring the issue comments of one run in line with its status. Returns
 * what was done per task, for logs and tests.
 */
export async function syncRunIssueComments(
  data: { organizationId?: string; runId?: string },
  deps: RunCommentDeps,
): Promise<Array<{ taskId: string; plan: RunCommentPlan['kind'] }>> {
  const { organizationId, runId } = data;
  if (!organizationId || !runId) return [];
  const store = deps.store ?? prismaRunCommentStore(organizationId);
  const tasks = await store.issueTasks(runId);
  if (tasks.length === 0) return [];
  const run = await store.loadRun(runId);
  if (!run) return [];
  const target = await (deps.loadTarget ?? loadIssueSyncTarget)(organizationId, run.projectId);
  if (!target) return [];

  const desired = desiredCommentState(run.status);
  const runUrl = runPageUrl(deps.webBaseUrl ?? process.env.WEB_BASE_URL, run.orgSlug, run.projectSlug, runId);
  const body = runCommentBody({ runId, state: desired, runUrl, approvalLabel: target.settings.approvalLabel });
  let client: RunCommentClient | null | undefined;
  const out: Array<{ taskId: string; plan: RunCommentPlan['kind'] }> = [];

  for (const task of tasks) {
    const issue = parseIssueSourceKey(task.sourceKey);
    // Only issues on the project's connected repo (the token's only repo).
    if (!issue || issue.repoFullName.toLowerCase() !== target.repoFullName.toLowerCase()) continue;
    const plan = planRunComment({ commentId: task.issueCommentId, state: task.issueCommentState }, desired);
    out.push({ taskId: task.id, plan: plan.kind });
    if (plan.kind === 'none') continue;
    if (client === undefined) client = await (deps.clientFor ?? issuesClientFor)(target);
    if (!client) {
      deps.logger.warn({ runId }, 'issue comment: GitHub App not configured; skipping');
      return out;
    }
    let commentId: string;
    if (plan.kind === 'edit') {
      try {
        await client.editComment(Number(plan.commentId), body);
        commentId = plan.commentId;
      } catch (err) {
        // Someone deleted the comment: post a fresh one rather than none.
        if ((err as { status?: number } | null)?.status !== 404) throw err;
        commentId = String((await client.postComment(issue.number, body)).id);
      }
    } else {
      commentId = String((await client.postComment(issue.number, body)).id);
    }
    await store.save(task.id, commentId, desired);
    deps.logger.info({ runId, issue: issue.number, state: desired, action: plan.kind }, 'issue comment: updated');
  }
  return out;
}
