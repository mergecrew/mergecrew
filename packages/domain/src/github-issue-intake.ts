/**
 * GitHub issues as the project's backlog.
 *
 * A trusted issue on the project's connected repo becomes a queued task
 * (an `intent_inbox_items` row keyed by `github:issue:<owner>/<repo>#<n>`).
 * Queuing never starts a run: runs still start only from "Run now" or an
 * enabled schedule, and a paused org / project still starts nothing.
 *
 * An issue is queued when it is open and either
 *   - carries the approval label (default `mergecrew:ready`) applied by a
 *     human maintainer (admin / maintain / write on the repo), or
 *   - was opened by a human maintainer AND the project turned on
 *     "auto-queue issues opened by maintainers" (off by default).
 *
 * Issues the mergecrew App opened itself (agents filing follow-ups) are
 * never queued on their own: they carry the proposed label (default
 * `mergecrew:proposed`) and wait for a maintainer to add the approval
 * label. The App applying the approval label doesn't count either, so
 * agents can't feed themselves work.
 *
 * Settings live on the project's tracker config (`tracker_targets.config`):
 * `approvalLabel`, `proposedLabel`, `autoQueueMaintainerIssues`,
 * `maxIssuesPerRun`.
 */
import {
  approvalLabelOrDefault,
  isValidApprovalLabel,
  type GitHubActor,
  type GitHubTrustGate,
} from './github-trust.js';
import {
  composeTaskBody,
  INTENT_STATUS_CANCELLED,
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
} from './task-intent.js';

export const DEFAULT_PROPOSED_LABEL = 'mergecrew:proposed';
/** Issues one run may file with tracker.create_issue unless configured. */
export const DEFAULT_MAX_ISSUES_PER_RUN = 5;
export const MAX_ISSUES_PER_RUN_LIMIT = 50;

/** Why a task created from an issue was cancelled. */
export const CANCEL_REASON_ISSUE_CLOSED = 'issue_closed';
export const CANCEL_REASON_ISSUE_NOT_APPROVED = 'issue_not_approved';
export const CANCEL_REASON_USER = 'user';
/** Cancellations the issue sync made, which the sync may undo when the issue qualifies again. */
const SYNC_CANCEL_REASONS = new Set([CANCEL_REASON_ISSUE_CLOSED, CANCEL_REASON_ISSUE_NOT_APPROVED]);

export interface IssueIntakeSettings {
  approvalLabel: string;
  proposedLabel: string;
  autoQueueMaintainerIssues: boolean;
  maxIssuesPerRun: number;
}

/** Normalize a configured proposed label; blank → default. */
export function proposedLabelOrDefault(label: unknown): string {
  return typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_PROPOSED_LABEL;
}

/** Normalize the per-run issue cap; anything invalid → default. */
export function maxIssuesPerRunOrDefault(value: unknown): number {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return DEFAULT_MAX_ISSUES_PER_RUN;
  return Math.min(n, MAX_ISSUES_PER_RUN_LIMIT);
}

/** The issue-backlog settings from a project's tracker config, defaults filled in. */
export function issueIntakeSettings(config: unknown): IssueIntakeSettings {
  const c = (config ?? {}) as Record<string, unknown>;
  return {
    approvalLabel: approvalLabelOrDefault(c.approvalLabel),
    proposedLabel: proposedLabelOrDefault(c.proposedLabel),
    autoQueueMaintainerIssues: c.autoQueueMaintainerIssues === true,
    maxIssuesPerRun: maxIssuesPerRunOrDefault(c.maxIssuesPerRun),
  };
}

/** GitHub label names: same rules as the approval label. */
export const isValidIssueLabel = isValidApprovalLabel;

// ─── Source keys ─────────────────────────────────────────────────────────

const SOURCE_KEY_RE = /^github:issue:([^/\s#]+\/[^/\s#]+)#(\d+)$/;

/** `github:issue:<owner>/<repo>#<number>`, repo lower-cased (GitHub names are case-insensitive). */
export function issueSourceKey(repoFullName: string, number: number): string {
  return `github:issue:${repoFullName.trim().toLowerCase()}#${number}`;
}

export function parseIssueSourceKey(key: string | null | undefined): { repoFullName: string; number: number } | null {
  const m = SOURCE_KEY_RE.exec(key ?? '');
  if (!m) return null;
  const number = Number(m[2]);
  return Number.isSafeInteger(number) && number > 0 ? { repoFullName: m[1]!, number } : null;
}

/** True for tasks that came from a GitHub issue. */
export function isIssueSourceKey(key: string | null | undefined): boolean {
  return parseIssueSourceKey(key) !== null;
}

// ─── Task body ───────────────────────────────────────────────────────────

export interface IssueContent {
  number: number;
  title: string;
  body?: string | null;
  html_url?: string | null;
}

/**
 * The task body for an issue: its title on the first line, then its body
 * (HTML comments from issue templates dropped) and a line naming the
 * issue, capped like a task typed on the Tasks page.
 */
export function issueTaskBody(issue: IssueContent): string {
  const title = (issue.title ?? '').replace(/\s+/g, ' ').trim().slice(0, TASK_TITLE_MAX) || `Issue #${issue.number}`;
  const source = `From GitHub issue #${issue.number}${issue.html_url ? `: ${issue.html_url}` : ''}`;
  const room = TASK_DESCRIPTION_MAX - source.length - 2;
  let text = (issue.body ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').trim();
  if (text.length > room) text = `${text.slice(0, Math.max(0, room - 1)).trimEnd()}…`;
  return composeTaskBody({ title, description: text ? `${text}\n\n${source}` : source });
}

// ─── Trust decision ──────────────────────────────────────────────────────

export interface IssueLike {
  number: number;
  state?: string | null;
  user?: GitHubActor | null;
  author_association?: string | null;
  labels?: Array<string | { name?: string | null }> | null;
  pull_request?: unknown;
}

export type IssueQueueVerdict =
  | { queue: true; via: 'approval_label' | 'maintainer_opened' }
  | {
      queue: false;
      reason: 'pull_request' | 'closed' | 'app_proposed' | 'auto_queue_off' | 'not_approved';
    };

function isBot(user: GitHubActor | null | undefined): boolean {
  const login = user?.login ?? '';
  return user?.type === 'Bot' || login.endsWith('[bot]');
}

/**
 * Should this issue be a queued task right now?
 *
 * `labeledBy` is the sender of a signed `issues.labeled` webhook for the
 * approval label; without it the latest `labeled` event is looked up.
 * Cheap checks come first, so an unlabeled issue costs no API call unless
 * the project auto-queues maintainer-opened issues. Fail-closed: an API
 * error while checking means "don't queue".
 */
export async function issueQueueVerdict(
  gate: GitHubTrustGate,
  issue: IssueLike,
  settings: Pick<IssueIntakeSettings, 'autoQueueMaintainerIssues'>,
  opts: { labeledBy?: GitHubActor | null } = {},
): Promise<IssueQueueVerdict> {
  if (issue.pull_request) return { queue: false, reason: 'pull_request' };
  if ((issue.state ?? 'open') !== 'open') return { queue: false, reason: 'closed' };

  if (gate.hasApprovalLabel(issue)) {
    const approver = opts.labeledBy ?? (await gate.approvalLabeler(issue));
    // Only a human maintainer approves: the App labelling its own issue
    // (or anyone else's) never queues work.
    if (approver && !isBot(approver) && (await gate.isTrustedActor(approver))) {
      return { queue: true, via: 'approval_label' };
    }
  }
  if (gate.isAppBot(issue.user)) return { queue: false, reason: 'app_proposed' };
  if (!settings.autoQueueMaintainerIssues) return { queue: false, reason: 'auto_queue_off' };
  if (!isBot(issue.user) && (await gate.isTrustedActor(issue.user, issue.author_association))) {
    return { queue: true, via: 'maintainer_opened' };
  }
  return { queue: false, reason: 'not_approved' };
}

// ─── Task plan ───────────────────────────────────────────────────────────

export interface ExistingIssueTask {
  id: string;
  status: string;
  body: string;
  cancelReason?: string | null;
  createdAt: Date;
  /** For picked-up tasks: the run that took it is still going. */
  runActive?: boolean;
}

/**
 * `explicit`: a maintainer just acted on the issue (added the approval
 * label). `passive`: anything else (opened, edited, reopened, the
 * reconcile pass).
 */
export type IssueTrigger = 'explicit' | 'passive';

export type IssueTaskAction =
  | { kind: 'create' }
  | { kind: 'update_body'; id: string }
  | { kind: 'cancel'; ids: string[]; reason: string }
  | { kind: 'none'; reason: 'not_queued' | 'up_to_date' | 'already_handled' | 'run_active' };

/**
 * What to do with the task rows for one issue, given whether it should be
 * queued now. Idempotent: replaying the same input after applying the
 * action yields `none`.
 *
 * - Not queueable: cancel its still-queued task (closed, or no longer
 *   approved). Picked-up tasks are left alone.
 * - Queueable with a queued task: refresh the body when the issue changed.
 * - Queueable without one: create a task when the issue never had one, or
 *   its last task was cancelled by the sync (the issue was closed or lost
 *   its label and now qualifies again). A task a person cancelled on the
 *   Tasks page, or one a run already took, comes back only when a
 *   maintainer re-applies the approval label (`explicit`), and never while
 *   a run is still working on it.
 */
export function planIssueTask(input: {
  verdict: IssueQueueVerdict;
  existing: ExistingIssueTask[];
  body: string;
  trigger: IssueTrigger;
}): IssueTaskAction {
  const { verdict, existing, body, trigger } = input;
  const queued = existing.filter((t) => t.status === INTENT_STATUS_QUEUED);
  if (!verdict.queue) {
    if (queued.length === 0) return { kind: 'none', reason: 'not_queued' };
    return {
      kind: 'cancel',
      ids: queued.map((t) => t.id),
      reason: verdict.reason === 'closed' ? CANCEL_REASON_ISSUE_CLOSED : CANCEL_REASON_ISSUE_NOT_APPROVED,
    };
  }
  if (queued.length > 0) {
    const current = queued[0]!;
    return current.body === body ? { kind: 'none', reason: 'up_to_date' } : { kind: 'update_body', id: current.id };
  }
  const latest = [...existing].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (!latest) return { kind: 'create' };
  if (latest.status === INTENT_STATUS_PICKED_UP && latest.runActive) return { kind: 'none', reason: 'run_active' };
  if (latest.status === INTENT_STATUS_CANCELLED && SYNC_CANCEL_REASONS.has(latest.cancelReason ?? '')) {
    return { kind: 'create' };
  }
  if (trigger === 'explicit') return { kind: 'create' };
  return { kind: 'none', reason: 'already_handled' };
}

// ─── Pull request ↔ issue ───────────────────────────────────────────────

/**
 * Issue numbers a PR on `repoFullName` should close: the tasks the run
 * worked on that came from issues on that same repo. Sorted, unique.
 */
export function issuesClosedByRun(sourceKeys: Array<string | null | undefined>, repoFullName: string): number[] {
  const repo = repoFullName.trim().toLowerCase();
  const out = new Set<number>();
  for (const key of sourceKeys) {
    const parsed = parseIssueSourceKey(key);
    if (parsed && parsed.repoFullName.toLowerCase() === repo) out.add(parsed.number);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * `body` with a `Closes #<n>` line for each issue it doesn't already
 * close (any of GitHub's closing keywords counts).
 */
export function withClosingKeywords(body: string, issueNumbers: number[]): string {
  const missing = issueNumbers.filter(
    (n) => !new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#${n}\\b`, 'i').test(body),
  );
  if (missing.length === 0) return body;
  const lines = missing.map((n) => `Closes #${n}`).join('\n');
  return body.trimEnd() ? `${body.trimEnd()}\n\n${lines}` : lines;
}
