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
 * agents can't feed themselves work, with one opt-in exception: with
 * `queueBacklogIssues` on, issues a backlog-mode run of the same project
 * filed (and labelled approved when filing) are queued too
 * (`backlog-mode.ts`). That lets the agents feed their own queue.
 *
 * An issue someone already took is never queued: it has an assignee, or
 * it carries the in-progress label (default `mergecrew:in-progress`)
 * that another run or project put on it. mergecrew adds that label when
 * a run claims the issue's task, so other tools and agents can skip it.
 *
 * An approved issue still waits while an issue it depends on is open:
 * any line of its body that says "Depends on" and names issues of the
 * same repo (`#12`, or the issue's URL). It is queued once all of them
 * are closed, so a maintainer can approve a whole planned sequence up
 * front and mergecrew works through it in order.
 *
 * An issue label that names one of the lifecycle's budget profiles
 * (`research`) tags the task (`[research] …`), so the run uses that
 * profile.
 *
 * Settings live on the project's tracker config (`tracker_targets.config`):
 * `approvalLabel`, `proposedLabel`, `inProgressLabel`, `needsOwnerLabel`,
 * `autoQueueMaintainerIssues`, `maxIssuesPerRun`, `priorityOrder`,
 * `queueBacklogIssues`.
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
/** Label mergecrew puts on an issue while a run works on it. */
export const DEFAULT_IN_PROGRESS_LABEL = 'mergecrew:in-progress';
/**
 * Label mergecrew puts on an issue when its run stopped with PLAN_GAP:
 * the task can't be done as written and waits for the owner.
 */
export const DEFAULT_NEEDS_OWNER_LABEL = 'mergecrew:needs-owner';
/** Issues one run may file with tracker.create_issue unless configured. */
export const DEFAULT_MAX_ISSUES_PER_RUN = 5;
export const MAX_ISSUES_PER_RUN_LIMIT = 50;

/** Why a task created from an issue was cancelled. */
export const CANCEL_REASON_ISSUE_CLOSED = 'issue_closed';
export const CANCEL_REASON_ISSUE_NOT_APPROVED = 'issue_not_approved';
/** Someone else took the issue: it was assigned, or another run or project labelled it in progress. */
export const CANCEL_REASON_ISSUE_CLAIMED = 'issue_claimed';
/** An issue it depends on was (re)opened: the task waits until that one is closed again. */
export const CANCEL_REASON_ISSUE_WAITING = 'issue_waiting';
export const CANCEL_REASON_USER = 'user';
/** Cancellations the issue sync made, which the sync may undo when the issue qualifies again. */
const SYNC_CANCEL_REASONS = new Set([
  CANCEL_REASON_ISSUE_CLOSED,
  CANCEL_REASON_ISSUE_NOT_APPROVED,
  CANCEL_REASON_ISSUE_CLAIMED,
  CANCEL_REASON_ISSUE_WAITING,
]);

export interface IssueIntakeSettings {
  approvalLabel: string;
  proposedLabel: string;
  inProgressLabel: string;
  /**
   * Put on an issue whose run stopped with PLAN_GAP (the approval label
   * comes off at the same time): the owner answers, then re-applies the
   * approval label to queue it again.
   */
  needsOwnerLabel: string;
  autoQueueMaintainerIssues: boolean;
  maxIssuesPerRun: number;
  /**
   * Milestone titles or label names, most important first. Runs take
   * queued tasks from issues matching an earlier entry first (lowest
   * issue number first within an entry); tasks matching no entry, and
   * tasks not from issues, come after, oldest first. Empty: oldest first.
   */
  priorityOrder: string[];
  /**
   * Issues a backlog-mode run files are also given the approval label
   * and queued (same project and repo; dependencies and priority still
   * apply). Off by default: they wait for a maintainer like any
   * agent-filed issue. On, the agents feed their own queue.
   */
  queueBacklogIssues: boolean;
}

/** Most entries a priority order may have, and the longest entry. */
export const PRIORITY_ORDER_MAX = 50;
export const PRIORITY_ENTRY_MAX = 100;

/**
 * Normalize a configured priority order: an array of strings, or one
 * string with an entry per line. Entries are trimmed; blanks, repeats
 * (case-insensitive) and anything past the limits are dropped.
 */
export function priorityOrderOrDefault(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const e = v.trim();
    if (!e || e.length > PRIORITY_ENTRY_MAX || seen.has(e.toLowerCase())) continue;
    seen.add(e.toLowerCase());
    out.push(e);
    if (out.length >= PRIORITY_ORDER_MAX) break;
  }
  return out;
}

/** Normalize a configured proposed label; blank → default. */
export function proposedLabelOrDefault(label: unknown): string {
  return typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_PROPOSED_LABEL;
}

/** Normalize a configured in-progress label; blank → default. */
export function inProgressLabelOrDefault(label: unknown): string {
  return typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_IN_PROGRESS_LABEL;
}

/** Normalize a configured needs-owner label; blank → default. */
export function needsOwnerLabelOrDefault(label: unknown): string {
  return typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_NEEDS_OWNER_LABEL;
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
    inProgressLabel: inProgressLabelOrDefault(c.inProgressLabel),
    needsOwnerLabel: needsOwnerLabelOrDefault(c.needsOwnerLabel),
    autoQueueMaintainerIssues: c.autoQueueMaintainerIssues === true,
    maxIssuesPerRun: maxIssuesPerRunOrDefault(c.maxIssuesPerRun),
    priorityOrder: priorityOrderOrDefault(c.priorityOrder),
    queueBacklogIssues: c.queueBacklogIssues === true,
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

export function parseIssueSourceKey(
  key: string | null | undefined,
): { repoFullName: string; number: number } | null {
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
  labels?: Array<string | { name?: string | null }> | null;
  milestone?: { title?: string | null } | null;
}

/** Issue numbers at or above this share the last rank slot within a priority entry. */
export const QUEUE_RANK_SPAN = 1_000_000;

/**
 * Where an issue's task sits in the run order: lower runs first. The
 * first `priorityOrder` entry naming the issue's milestone or one of its
 * labels (case-insensitive) sets the band; the issue number orders tasks
 * within it. Null when no entry matches: the task runs after every
 * ranked one, with other unranked tasks oldest first.
 */
export function issueQueueRank(
  issue: Pick<IssueContent, 'number' | 'labels' | 'milestone'>,
  priorityOrder: readonly string[],
): number | null {
  if (priorityOrder.length === 0) return null;
  const names = new Set(labelList(issue.labels).map((l) => l.toLowerCase()));
  const milestone = (issue.milestone?.title ?? '').trim().toLowerCase();
  if (milestone) names.add(milestone);
  const band = priorityOrder.findIndex((e) => names.has(e.trim().toLowerCase()));
  if (band < 0) return null;
  return band * QUEUE_RANK_SPAN + Math.min(Math.max(issue.number, 0), QUEUE_RANK_SPAN - 1);
}

function labelList(labels: IssueContent['labels']): string[] {
  return (labels ?? [])
    .map((l) => (typeof l === 'string' ? l : (l?.name ?? '')).trim())
    .filter(Boolean);
}

/**
 * The budget profile an issue's labels pick: the first of the
 * lifecycle's profiles (in declaration order) that one of the labels
 * names, case-insensitively. `default` is never picked by a label: an
 * untagged task already uses it. Null when none matches.
 */
export function issueBudgetProfile(
  labels: IssueContent['labels'],
  budgetProfiles: readonly string[],
): string | null {
  const have = new Set(labelList(labels).map((l) => l.toLowerCase()));
  for (const p of budgetProfiles) {
    const name = p.trim().toLowerCase();
    if (name && name !== 'default' && /^[a-z0-9][a-z0-9_-]*$/.test(name) && have.has(name))
      return name;
  }
  return null;
}

/**
 * The task body for an issue: its title on the first line, then its body
 * (HTML comments from issue templates dropped) and a line naming the
 * issue, capped like a task typed on the Tasks page. When a label names
 * one of `budgetProfiles`, the title starts with that profile's tag
 * (`[research] …`) so the run uses it.
 */
export function issueTaskBody(
  issue: IssueContent,
  opts: { budgetProfiles?: readonly string[] } = {},
): string {
  const profile = issueBudgetProfile(issue.labels, opts.budgetProfiles ?? []);
  const tag = profile ? `[${profile}] ` : '';
  const title =
    `${tag}${(issue.title ?? '').replace(/\s+/g, ' ').trim()}`.slice(0, TASK_TITLE_MAX).trim() ||
    `Issue #${issue.number}`;
  const source = `From GitHub issue #${issue.number}${issue.html_url ? `: ${issue.html_url}` : ''}`;
  const room = TASK_DESCRIPTION_MAX - source.length - 2;
  let text = (issue.body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (text.length > room) text = `${text.slice(0, Math.max(0, room - 1)).trimEnd()}…`;
  return composeTaskBody({ title, description: text ? `${text}\n\n${source}` : source });
}

// ─── Dependencies ────────────────────────────────────────────────────────

/** The longest "Depends on" list read from one issue. */
export const MAX_ISSUE_DEPENDENCIES = 50;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Issues of `repoFullName` that an issue says it depends on: the `#12`
 * references and same-repo issue URLs after each "Depends on" (any case,
 * markdown emphasis allowed), up to the end of that sentence or line.
 * References earlier on the line or in a later sentence ("(epic #155).
 * Depends on: nothing. Who: …") don't count. Other repos' references,
 * the issue itself and anything after the cap are ignored. Sorted,
 * unique.
 */
export function issueDependencies(
  body: string | null | undefined,
  repoFullName: string,
  self?: number,
): number[] {
  const out = new Set<number>();
  const urlRe = new RegExp(
    `https?://github\\.com/${escapeRegExp(repoFullName.trim())}/issues/(\\d+)`,
    'gi',
  );
  for (const line of (body ?? '').split(/\r?\n/)) {
    for (const phrase of line.matchAll(/depends\s+on/gi)) {
      // The list runs to the end of its sentence: a '.' before a space or the line end.
      const rest = line.slice((phrase.index ?? 0) + phrase[0].length);
      const end = rest.search(/\.(?=\s|$)/);
      const part = end < 0 ? rest : rest.slice(0, end);
      // Same-repo URLs first, then strip every URL so `other/repo#3` style
      // links and other repos' URLs don't contribute bare numbers.
      for (const m of part.matchAll(urlRe)) out.add(Number(m[1]));
      const bare = part.replace(/https?:\/\/\S+/gi, ' ');
      for (const m of bare.matchAll(/(^|[^\w/#])#(\d+)\b/g)) out.add(Number(m[2]));
    }
  }
  return [...out]
    .filter((n) => Number.isSafeInteger(n) && n > 0 && n !== self)
    .sort((a, b) => a - b)
    .slice(0, MAX_ISSUE_DEPENDENCIES);
}

// ─── Trust decision ──────────────────────────────────────────────────────

export interface IssueLike {
  number: number;
  state?: string | null;
  user?: GitHubActor | null;
  author_association?: string | null;
  labels?: Array<string | { name?: string | null }> | null;
  assignee?: GitHubActor | null;
  assignees?: GitHubActor[] | null;
  pull_request?: unknown;
}

export type IssueQueueVerdict =
  | { queue: true; via: 'approval_label' | 'maintainer_opened' | 'backlog_run' }
  | {
      queue: false;
      reason:
        | 'pull_request'
        | 'closed'
        | 'claimed'
        | 'app_proposed'
        | 'auto_queue_off'
        | 'not_approved';
    }
  /** Approved, but an issue it depends on is still open. */
  | { queue: false; reason: 'waiting'; openDependencies: number[] };

// ─── Claims ─────────────────────────────────────────────────────────────

/**
 * What a project's own task rows say about the in-progress label:
 * `checked` (the claim re-check passed, the label is being added),
 * `added` (the run's label is on), `kept` (the run finished with a PR
 * that closes the issue, so the label stays until it merges),
 * `removed` (taken off again) or `skipped` (the claim found the issue
 * taken and the run was cancelled without touching the issue).
 */
export type IssueLabelState = 'checked' | 'added' | 'kept' | 'removed' | 'skipped';

/** Label states meaning this project put the in-progress label on the issue and still owns it. */
export const HELD_LABEL_STATES: ReadonlySet<string> = new Set(['checked', 'added', 'kept']);

function hasLabel(labels: IssueLike['labels'], name: string): boolean {
  const want = name.trim().toLowerCase();
  return (labels ?? []).some(
    (l) => (typeof l === 'string' ? l : (l?.name ?? '')).trim().toLowerCase() === want,
  );
}

/** The issue carries `name` (case-insensitive). */
export const issueHasLabel = hasLabel;

/**
 * Has someone else taken this issue? True when it has an assignee, or
 * carries the in-progress label and this project doesn't hold that
 * label itself (`heldHere`: one of its runs put it there).
 */
export function issueClaimedElsewhere(
  issue: Pick<IssueLike, 'labels' | 'assignee' | 'assignees'>,
  inProgressLabel: string,
  heldHere = false,
): boolean {
  if ((issue.assignees ?? []).some((a) => !!a?.login) || !!issue.assignee?.login) return true;
  return !heldHere && hasLabel(issue.labels, inProgressLabel);
}

function isBot(user: GitHubActor | null | undefined): boolean {
  const login = user?.login ?? '';
  return user?.type === 'Bot' || login.endsWith('[bot]');
}

/**
 * Should this issue be a queued task right now?
 *
 * `labeledBy` is the sender of a signed `issues.labeled` webhook for the
 * approval label; without it the latest `labeled` event is looked up.
 * `heldHere`: this project's own run put the in-progress label on the
 * issue, so that label doesn't count as someone else's claim.
 * Cheap checks come first, so an unlabeled issue costs no API call unless
 * the project auto-queues maintainer-opened issues. Fail-closed: an API
 * error while checking means "don't queue".
 */
export async function issueQueueVerdict(
  gate: GitHubTrustGate,
  issue: IssueLike,
  settings: Pick<IssueIntakeSettings, 'autoQueueMaintainerIssues'> &
    Partial<Pick<IssueIntakeSettings, 'inProgressLabel' | 'queueBacklogIssues'>>,
  opts: {
    labeledBy?: GitHubActor | null;
    heldHere?: boolean;
    /**
     * Whether a backlog-mode run of this project filed the issue with
     * the approval label (its recorded `tracker.create_issue` call). Only
     * asked when `queueBacklogIssues` is on and the App both opened the
     * issue and applied the label. Omitted: such issues aren't queued.
     */
    filedByBacklogRun?: () => Promise<boolean>;
    /**
     * The issue's dependencies that are still open. Only called when the
     * issue would otherwise be queued, so unapproved issues cost no
     * lookups. Omitted: dependencies aren't checked.
     */
    openDependencies?: () => Promise<number[]>;
  } = {},
): Promise<IssueQueueVerdict> {
  const verdict = await baseQueueVerdict(gate, issue, settings, opts);
  if (!verdict.queue || !opts.openDependencies) return verdict;
  const open = await opts.openDependencies();
  return open.length > 0 ? { queue: false, reason: 'waiting', openDependencies: open } : verdict;
}

async function baseQueueVerdict(
  gate: GitHubTrustGate,
  issue: IssueLike,
  settings: Pick<IssueIntakeSettings, 'autoQueueMaintainerIssues'> &
    Partial<Pick<IssueIntakeSettings, 'inProgressLabel' | 'queueBacklogIssues'>>,
  opts: {
    labeledBy?: GitHubActor | null;
    heldHere?: boolean;
    filedByBacklogRun?: () => Promise<boolean>;
  },
): Promise<IssueQueueVerdict> {
  if (issue.pull_request) return { queue: false, reason: 'pull_request' };
  if ((issue.state ?? 'open') !== 'open') return { queue: false, reason: 'closed' };
  // Someone else took it (assigned, or labelled in progress by another
  // run or project): never queue it, so two agents don't work one ticket.
  if (
    issueClaimedElsewhere(issue, inProgressLabelOrDefault(settings.inProgressLabel), opts.heldHere)
  ) {
    return { queue: false, reason: 'claimed' };
  }

  if (gate.hasApprovalLabel(issue)) {
    const approver = opts.labeledBy ?? (await gate.approvalLabeler(issue));
    // Only a human maintainer approves: the App labelling its own issue
    // (or anyone else's) never queues work.
    if (approver && !isBot(approver) && (await gate.isTrustedActor(approver))) {
      return { queue: true, via: 'approval_label' };
    }
    // Opt-in exception: the project lets its backlog-mode runs queue the
    // issues they file. The App must have opened the issue and applied
    // the label, and this project's own run must have filed it so.
    if (
      settings.queueBacklogIssues === true &&
      opts.filedByBacklogRun &&
      gate.isAppBot(issue.user) &&
      gate.isAppBot(approver) &&
      (await opts.filedByBacklogRun())
    ) {
      return { queue: true, via: 'backlog_run' };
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
  /** The in-progress label as this task's run left it (`IssueLabelState`). */
  issueLabelState?: string | null;
  /** Where the task sits in the run order (`issueQueueRank`). */
  queueRank?: number | null;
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
 * - Not queueable: cancel its still-queued task (closed, taken by
 *   someone else, or no longer approved). Picked-up tasks are left alone.
 * - Queueable with a queued task: refresh the body (and run-order rank)
 *   when the issue changed.
 * - Queueable without one: create a task when the issue never had one, or
 *   its last task was cancelled by the sync (the issue was closed, taken
 *   by someone else, or lost its label, and now qualifies again). A task a person cancelled on the
 *   Tasks page, or one a run already took, comes back only when a
 *   maintainer re-applies the approval label (`explicit`), and never while
 *   a run is still working on it.
 */
export function planIssueTask(input: {
  verdict: IssueQueueVerdict;
  existing: ExistingIssueTask[];
  body: string;
  trigger: IssueTrigger;
  /** The task's run-order rank now; a queued task whose rank changed is updated. Omitted: not compared. */
  queueRank?: number | null;
}): IssueTaskAction {
  const { verdict, existing, body, trigger, queueRank } = input;
  const queued = existing.filter((t) => t.status === INTENT_STATUS_QUEUED);
  if (!verdict.queue) {
    if (queued.length === 0) return { kind: 'none', reason: 'not_queued' };
    return {
      kind: 'cancel',
      ids: queued.map((t) => t.id),
      reason:
        verdict.reason === 'closed'
          ? CANCEL_REASON_ISSUE_CLOSED
          : verdict.reason === 'claimed'
            ? CANCEL_REASON_ISSUE_CLAIMED
            : verdict.reason === 'waiting'
              ? CANCEL_REASON_ISSUE_WAITING
              : CANCEL_REASON_ISSUE_NOT_APPROVED,
    };
  }
  if (queued.length > 0) {
    const current = queued[0]!;
    const rankChanged = queueRank !== undefined && (current.queueRank ?? null) !== queueRank;
    return current.body === body && !rankChanged
      ? { kind: 'none', reason: 'up_to_date' }
      : { kind: 'update_body', id: current.id };
  }
  const latest = [...existing].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (!latest) return { kind: 'create' };
  if (latest.status === INTENT_STATUS_PICKED_UP && latest.runActive)
    return { kind: 'none', reason: 'run_active' };
  if (
    latest.status === INTENT_STATUS_CANCELLED &&
    SYNC_CANCEL_REASONS.has(latest.cancelReason ?? '')
  ) {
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
export function issuesClosedByRun(
  sourceKeys: Array<string | null | undefined>,
  repoFullName: string,
): number[] {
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
    (n) =>
      !new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#${n}\\b`, 'i').test(body),
  );
  if (missing.length === 0) return body;
  const lines = missing.map((n) => `Closes #${n}`).join('\n');
  return body.trimEnd() ? `${body.trimEnd()}\n\n${lines}` : lines;
}

// ─── Issue titles (dedupe for tracker.create_issue) ─────────────────────

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1),
  );
}

/**
 * Word-overlap (Jaccard) similarity of two issue titles, 0..1. Case,
 * punctuation and one-letter words are ignored.
 */
export function issueTitleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0)
    return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / (ta.size + tb.size - shared);
}

/** Titles at or above this similarity count as the same issue. */
export const DUPLICATE_TITLE_SIMILARITY = 0.8;

/** A title needs this many words before containment alone makes it a duplicate. */
const CONTAINMENT_MIN_WORDS = 5;

/**
 * True when every word of the shorter title appears in the longer one,
 * and the shorter has at least `CONTAINMENT_MIN_WORDS` words: the same
 * issue with a few words added ("…target" vs "…target; budgets need owner").
 */
function titleContained(a: string, b: string): boolean {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (small.size < CONTAINMENT_MIN_WORDS) return false;
  for (const w of small) if (!large.has(w)) return false;
  return true;
}

/**
 * The first open issue whose title matches `title` closely enough (word
 * overlap at or above `threshold`, or one title's words all in the
 * other's), if any.
 */
export function findSimilarIssue<T extends { title: string }>(
  title: string,
  open: T[],
  threshold = DUPLICATE_TITLE_SIMILARITY,
): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const i of open) {
    const s = titleContained(title, i.title) ? 1 : issueTitleSimilarity(title, i.title);
    if (s >= threshold && s > bestScore) {
      best = i;
      bestScore = s;
    }
  }
  return best;
}

// ─── Backlog files ──────────────────────────────────────────────────────

const BACKLOG_FILE_RE =
  /(?:^|\/)(?:backlog|todos?|roadmap|follow[-_]?ups?)(?:[-_. ][^/]*)?(?:\.(?:md|mdx|markdown|txt|rst|org))?$/i;

/**
 * Changed paths that look like backlog / TODO / roadmap files. With a
 * tracker configured, follow-ups belong in issues, so edits to these
 * files are flagged for reviewers (not blocked). Source files such as
 * `todo.ts` or `roadmap.tsx` don't count.
 */
export function backlogFileEdits(paths: string[]): string[] {
  return paths.filter((p) => {
    const name = p.split('/').pop() ?? '';
    if (
      /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|cs|rs|php|swift|vue|svelte|json|ya?ml|css|scss|html?)$/i.test(
        name,
      )
    ) {
      return false;
    }
    return BACKLOG_FILE_RE.test(p);
  });
}
