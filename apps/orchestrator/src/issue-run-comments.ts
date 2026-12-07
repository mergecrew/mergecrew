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
  issueHasLabel,
  parseIssueSourceKey,
  runDryRunOf,
  scanText,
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
 *   - finished without one (e.g. plan-only): the label comes off;
 *   - stopped with PLAN_GAP (a Planner or Coder found the task can't be
 *     done as written, nothing committed): the label comes off, the
 *     comment is edited to quote the gap and say what to do, the
 *     needs-owner label (default `mergecrew:needs-owner`) goes on and
 *     the approval label comes off, so the issue isn't queued again
 *     until a maintainer answers and re-applies it. These GitHub calls
 *     are best effort: an error is logged and the rest still runs.
 *   - failed after its Coder ran out of turns once more than the
 *     continuations allow (the work so far is in a draft pull request):
 *     handed back the same way, with a comment that suggests splitting
 *     the task. A run whose unfinished work was queued to continue gives
 *     the task up (like a plan-only run): only its label comes off.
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

export type RunCommentState = 'started' | 'failed' | 'cancelled' | 'plan_gap';

/** States that report how the run ended; the comment never goes back to "started" from one. */
const OUTCOME_STATES = new Set(['failed', 'cancelled', 'plan_gap']);

/** Which agent stopped the run with PLAN_GAP, and what it said. */
export interface RunPlanGap {
  agentKind: string;
  text: string;
  /**
   * The hand-back is for unfinished work: the agent ran out of turns in
   * more runs than the continuations allow (`saves` runs in all). The
   * run failed and its draft pull request holds the work so far.
   */
  unfinished?: { saves: number; prNumber: number | null } | null;
}

/** Events that can change a run's issue comment or claim label. */
export const RUN_COMMENT_EVENTS = new Set(['TASK_CLAIMED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED']);

/**
 * What the comment should say for a run in this status. `planGap`: the
 * run stopped with PLAN_GAP and opened no pull request, or (`unfinished`)
 * it failed with its work saved unfinished and the task handed back.
 */
export function desiredCommentState(
  runStatus: string,
  planGap = false,
  unfinished = false,
): RunCommentState {
  if (planGap && unfinished && (runStatus === 'failed' || runStatus === 'done')) return 'plan_gap';
  if (runStatus === 'failed') return 'failed';
  if (runStatus === 'cancelled') return 'cancelled';
  if (runStatus === 'done' && planGap) return 'plan_gap';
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
  if (desired === 'started' && OUTCOME_STATES.has(stored.state ?? '')) return { kind: 'none' };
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

/** Longest PLAN_GAP text the issue comment quotes. */
export const PLAN_GAP_QUOTE_MAX = 3_000;

/** The agent's name as the comment shows it. */
function agentName(kind: string): string {
  return kind === 'Planner' ? 'Planner' : kind === 'Coder' ? 'Coder' : kind || 'An agent';
}

/** Zero-width joiner: keeps the text readable but breaks GitHub's autolinking. */
const ZWJ = '\u200d';

/**
 * `text` with GitHub's notifying / cross-linking references broken up:
 * `@user` and `@org/team` mentions, and `#123` / `owner/repo#123` issue
 * references, get a zero-width joiner after the `@` or `#`. Quoted agent
 * text must not ping people or link other issues and pull requests.
 */
export function neutralizeGitHubRefs(text: string): string {
  return text.replace(/(^|[^\w`@])@(?=[A-Za-z0-9])/g, `$1@${ZWJ}`).replace(/#(?=\d)/g, `#${ZWJ}`);
}

/**
 * `text` as a markdown blockquote, at most `max` characters of it. A
 * longer text is cut at a line break where it can be, and a code fence
 * the cut leaves open is closed so the rest of the comment renders.
 * Mentions and issue references are neutralized (`neutralizeGitHubRefs`).
 */
export function quotePlanGap(text: string, max = PLAN_GAP_QUOTE_MAX): string {
  let t = neutralizeGitHubRefs(text.trim().replace(/\r\n?/g, '\n'));
  let trimmed = false;
  if (t.length > max) {
    const cut = t.slice(0, max);
    const nl = cut.lastIndexOf('\n');
    t = (nl > max * 0.6 ? cut.slice(0, nl) : cut).trimEnd();
    trimmed = true;
  }
  if ((t.match(/^\s*(```|~~~)/gm) ?? []).length % 2 === 1) t += '\n```';
  if (trimmed) t += '\n\n…(trimmed; the full text is on the run page)';
  return t
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');
}

/**
 * The comment text. Product-level only: no failure details, hosts or ids
 * beyond the run link. A PLAN_GAP comment quotes the agent's own answer,
 * which is what the owner has to act on.
 */
export function runCommentBody(opts: {
  runId: string;
  state: RunCommentState;
  runUrl: string | null;
  approvalLabel: string;
  planGap?: RunPlanGap | null;
  /** The PLAN_GAP text looked like it held a secret: say so instead of quoting it. */
  planGapWithheld?: boolean;
}): string {
  const run = opts.runUrl ? `[mergecrew run](${opts.runUrl})` : 'mergecrew run';
  const again = `To queue it for another run, remove the \`${opts.approvalLabel}\` label and add it again.`;
  if (opts.state === 'plan_gap' && opts.planGap?.unfinished) {
    const who = agentName(opts.planGap.agentKind);
    const { saves, prNumber } = opts.planGap.unfinished;
    const pr = prNumber != null ? `draft pull request #${prNumber}` : 'a draft pull request';
    return [
      `<!-- mergecrew:run:${opts.runId} -->`,
      `The ${run} that picked up this issue stopped: the ${who} ran out of turns ${saves} runs in a row before finishing. The work so far is saved in ${pr}, which Mergecrew never merges on its own.`,
      '',
      `**What to do:** the task is likely too big for one run. Split it into smaller issues (or narrow this one down), then add the \`${opts.approvalLabel}\` label again to queue it. You can also finish the draft by hand.`,
    ].join('\n');
  }
  if (opts.state === 'plan_gap') {
    const who = agentName(opts.planGap?.agentKind ?? '');
    const stopped = `The ${run} that picked up this issue stopped: the ${who} found the task can't be done as written, so nothing was changed and no pull request was opened.`;
    const said = opts.planGapWithheld
      ? `${stopped} The agent's explanation was withheld: it looked like it contained a secret.`
      : opts.planGap?.text
        ? `${stopped} It said:\n\n${quotePlanGap(opts.planGap.text)}`
        : stopped;
    return [
      `<!-- mergecrew:run:${opts.runId} -->`,
      said,
      '',
      `**What to do:** answer on this issue or edit it with what's missing, then add the \`${opts.approvalLabel}\` label again to queue it for another run.`,
    ].join('\n');
  }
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
  /** The run's last PLAN_GAP_REPORTED, or null when no agent stopped with PLAN_GAP. */
  planGap?: RunPlanGap | null;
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
      const gap = await withTenant(organizationId, (tx) =>
        tx.timelineEvent.findFirst({
          where: { organizationId, dailyRunId: runId, type: 'PLAN_GAP_REPORTED' },
          orderBy: { id: 'desc' },
          select: { payload: true },
        }),
      );
      const gapPayload = (gap?.payload ?? null) as {
        agentKind?: unknown;
        text?: unknown;
        unfinished?: unknown;
        saves?: unknown;
        prNumber?: unknown;
      } | null;
      return {
        status: run.status,
        projectId: run.projectId,
        orgSlug: run.project.organization.slug,
        projectSlug: run.project.slug,
        openedPr: run.changesets.length > 0,
        dryRun: runDryRunOf(run.metadata) ?? run.project.dryRun,
        planGap: gap
          ? {
              agentKind: typeof gapPayload?.agentKind === 'string' ? gapPayload.agentKind : '',
              text: typeof gapPayload?.text === 'string' ? gapPayload.text : '',
              unfinished:
                gapPayload?.unfinished === true
                  ? {
                      saves: typeof gapPayload.saves === 'number' ? gapPayload.saves : 0,
                      prNumber:
                        typeof gapPayload.prNumber === 'number' ? gapPayload.prNumber : null,
                    }
                  : null,
            }
          : null,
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
  // A PLAN_GAP only counts when the run ended without a pull request
  // (another chain of the run may still have opened one), except an
  // unfinished-work hand-back, whose draft pull request holds the work.
  const planGap = run.planGap && (!run.openedPr || run.planGap.unfinished) ? run.planGap : null;
  const desired = desiredCommentState(run.status, planGap !== null, !!planGap?.unfinished);
  // Same outbound guard as agent text posted to pull requests: a PLAN_GAP
  // that looks like it holds secret material is not quoted on the issue.
  const secretKinds =
    desired === 'plan_gap' && planGap?.text
      ? [...new Set(scanText(planGap.text, 'PLAN_GAP quote').map((f) => f.kind))]
      : [];
  if (secretKinds.length > 0) {
    deps.logger.warn(
      { runId, kinds: secretKinds },
      'issue plan gap: PLAN_GAP text looks like it holds a secret; not quoting it',
    );
  }
  const runUrl = runPageUrl(deps.webBaseUrl ?? process.env.WEB_BASE_URL, run.orgSlug, run.projectSlug, runId);
  const body = runCommentBody({
    runId,
    state: desired,
    runUrl,
    approvalLabel: target.settings.approvalLabel,
    planGap,
    planGapWithheld: secretKinds.length > 0,
  });
  // PLAN_GAP hand-back calls are best effort: the run is over, so a
  // GitHub error is logged and the rest still runs.
  const tryGitHub = async <T>(
    what: string,
    issueNumber: number,
    fn: () => Promise<T>,
  ): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      deps.logger.warn(
        { runId, issue: issueNumber, err: (err as Error)?.message ?? String(err) },
        `issue plan gap: ${what} failed`,
      );
      return undefined;
    }
  };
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
      // Held here too: an earlier run of this same task (unfinished work
      // queued to continue) put the label on and hasn't taken it off yet.
      const held =
        (task.issueLabelRunId !== null &&
          task.issueLabelRunId !== runId &&
          HELD_LABEL_STATES.has(task.issueLabelState ?? '')) ||
        (await store.labelHeldByProject(run.projectId, task.sourceKey!, task.id));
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
      // Picked up again after a PLAN_GAP hand-back: the owner answered.
      if (now && issueHasLabel(now.labels, target.settings.needsOwnerLabel)) {
        await tryGitHub('removing the needs-owner label', issue.number, () =>
          client!.removeLabel(issue.number, target.settings.needsOwnerLabel),
        );
      }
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
      const remove = () => client!.removeLabel(issue.number, label);
      if (desired === 'plan_gap')
        await tryGitHub('removing the in-progress label', issue.number, remove);
      else await remove();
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
    if (desired === 'plan_gap') {
      // Hand the issue back: flag it for the owner and take the approval
      // label off, so it isn't queued again until a maintainer re-applies it.
      await tryGitHub('adding the needs-owner label', issue.number, () =>
        client!.addLabel(issue.number, target.settings.needsOwnerLabel),
      );
      await tryGitHub('removing the approval label', issue.number, () =>
        client!.removeLabel(issue.number, target.settings.approvalLabel),
      );
      const commentId = await tryGitHub('updating the comment', issue.number, () =>
        writeComment(client!, issue.number, plan, body),
      );
      if (commentId === undefined) continue;
      await store.save(task.id, commentId, desired);
      deps.logger.info(
        { runId, issue: issue.number, state: desired, action: plan.kind },
        'issue comment: updated',
      );
      continue;
    }
    const commentId = await writeComment(client!, issue.number, plan, body);
    await store.save(task.id, commentId, desired);
    deps.logger.info({ runId, issue: issue.number, state: desired, action: plan.kind }, 'issue comment: updated');
  }
  return out;
}

/** Edit the run's comment (or post it); returns the comment id. */
async function writeComment(
  client: RunCommentClient,
  issueNumber: number,
  plan: Exclude<RunCommentPlan, { kind: 'none' }>,
  body: string,
): Promise<string> {
  if (plan.kind === 'edit') {
    try {
      await client.editComment(Number(plan.commentId), body);
      return plan.commentId;
    } catch (err) {
      // Someone deleted the comment: post a fresh one rather than none.
      if ((err as { status?: number } | null)?.status !== 404) throw err;
    }
  }
  return String((await client.postComment(issueNumber, body)).id);
}
