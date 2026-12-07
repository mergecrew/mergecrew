import { isRestrictedAgentKind } from './agent-tool-policy.js';
import { PLAN_GAP_PREFIX } from './plan-gap.js';

/**
 * Work a code-writing step leaves behind when it runs out of turns (or
 * budget) before it commits.
 *
 * The step's uncommitted changes are committed by the runner as a WIP
 * commit on the run branch, pushed and opened as a draft pull request
 * titled "Unfinished: …". An approval request with reason
 * `UNFINISHED_APPROVAL_REASON` holds it, so auto-merge never merges it
 * (auto-merge skips a pull request with an open approval request). The
 * request's `details` (`UnfinishedDetails`) is also the continuation
 * record: the task goes back to the queue, and the next run that claims
 * it checks out the same branch, takes over the changeset and is told
 * how far the previous run got. After `MAX_CONTINUATIONS` continuations
 * the task is handed back to the owner instead (a PLAN_GAP-style issue
 * comment suggesting the task be split).
 */

/** Approval request reason that holds a changeset saved unfinished. */
export const UNFINISHED_APPROVAL_REASON = 'unfinished';

/** Runs that may continue one task after the first one ran out; then the owner gets it back. */
export const MAX_CONTINUATIONS = 2;

/** Step failure reasons the agent loop uses when a step runs out of turns / tool calls. */
export const TURN_LIMIT_FAILURE_REASON = 'step_iteration_budget_exhausted';
export const TOOL_CALL_LIMIT_FAILURE_REASON = 'tool_call_budget_exhausted';

/** Title prefix of an unfinished pull request. */
export const UNFINISHED_PR_TITLE_PREFIX = 'Unfinished: ';

/** Skills that change the repository: an agent bound to one writes code. */
export const CODE_WRITING_SKILLS: readonly string[] = [
  'repo.write_file',
  'repo.edit_file',
  'repo.delete_file',
  'repo.move_file',
  'repo.git.commit',
];

/** How a step ran out: its turns, its tool calls, or a budget. */
export type UnfinishedStop = 'turn_limit' | 'tool_call_limit' | 'budget';

/** The way a step's outcome ran out before it finished, or null when it didn't. */
export function unfinishedStopOf(outcome: {
  kind: string;
  reason?: string | null;
}): UnfinishedStop | null {
  if (outcome.kind === 'budget_exhausted') return 'budget';
  if (outcome.kind !== 'failed') return null;
  if (outcome.reason === TURN_LIMIT_FAILURE_REASON) return 'turn_limit';
  if (outcome.reason === TOOL_CALL_LIMIT_FAILURE_REASON) return 'tool_call_limit';
  return null;
}

/** An agent of this kind, bound to these skills, writes code (and may leave uncommitted work). */
export function agentWritesCode(
  kind: string,
  skills: ReadonlyArray<string | { name: string }>,
): boolean {
  if (isRestrictedAgentKind(kind)) return false;
  return skills.some((s) => CODE_WRITING_SKILLS.includes(typeof s === 'string' ? s : s.name));
}

const STOP_LABEL: Record<UnfinishedStop, string> = {
  turn_limit: 'turn limit reached',
  tool_call_limit: 'tool call limit reached',
  budget: 'budget reached',
};

/** Subject of the commit the runner makes from a step's uncommitted work. */
export function unfinishedCommitMessage(stop: UnfinishedStop): string {
  return `WIP: unfinished (${STOP_LABEL[stop]})`;
}

/** Pull request title of unfinished work. */
export function unfinishedPrTitle(title: string): string {
  const t = title.trim() || 'Work in progress';
  return t.startsWith(UNFINISHED_PR_TITLE_PREFIX) ? t : `${UNFINISHED_PR_TITLE_PREFIX}${t}`;
}

/** `title` without the unfinished prefix (the work was finished by a later run). */
export function finishedPrTitle(title: string): string {
  return title.startsWith(UNFINISHED_PR_TITLE_PREFIX)
    ? title.slice(UNFINISHED_PR_TITLE_PREFIX.length).trim() || title
    : title;
}

/** What `details` of an `unfinished` approval request records. */
export interface UnfinishedDetails {
  /** The task the work is for (the run's picked-up task), or null for a run without one. */
  intentId: string | null;
  branch: string;
  /** Times the work was saved unfinished: 1 for the first run, +1 per continuation that ran out too. */
  saves: number;
  stop: UnfinishedStop;
  agentKind: string;
  /** The run (and step) that saved it last. */
  runId: string;
  stepId: string;
  /** Short summary of the diff so far ("3 files changed (+40 −2): …"). */
  summary: string;
  /** The step's last words (what it said it was doing), trimmed. */
  notes: string;
  prNumber: number | null;
  prUrl: string | null;
  /** The run that took the work over to continue it. */
  resumedRunId?: string | null;
}

/** Longest step notes kept on the record (and passed on to the next run). */
export const UNFINISHED_NOTES_MAX = 2_000;

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** `details` of an `unfinished` approval request, or null when it isn't one. */
export function parseUnfinishedDetails(raw: unknown): UnfinishedDetails | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  const branch = str(d.branch);
  if (!branch) return null;
  const stop = d.stop === 'tool_call_limit' || d.stop === 'budget' ? d.stop : 'turn_limit';
  return {
    intentId: str(d.intentId),
    branch,
    saves:
      typeof d.saves === 'number' && Number.isFinite(d.saves) && d.saves > 0
        ? Math.floor(d.saves)
        : 1,
    stop,
    agentKind: str(d.agentKind) ?? 'Coder',
    runId: str(d.runId) ?? '',
    stepId: str(d.stepId) ?? '',
    summary: str(d.summary) ?? '',
    notes: str(d.notes) ?? '',
    prNumber: typeof d.prNumber === 'number' ? d.prNumber : null,
    prUrl: str(d.prUrl),
    resumedRunId: str(d.resumedRunId),
  };
}

/**
 * What happens to the task after its work was saved unfinished for the
 * `saves`-th time: queued again to continue (continuation `saves`, at
 * most `cap`), or handed back to the owner. A run without a task has
 * nothing to queue: its work just stays in the draft.
 */
export type UnfinishedNext =
  | { kind: 'continue'; continuation: number }
  | { kind: 'hand_back' }
  | { kind: 'none' };

export function planUnfinishedNext(
  saves: number,
  hasTask: boolean,
  cap = MAX_CONTINUATIONS,
): UnfinishedNext {
  if (!hasTask) return { kind: 'none' };
  return saves <= cap ? { kind: 'continue', continuation: saves } : { kind: 'hand_back' };
}

/** One-paragraph summary of a diff, for the record and the next run's input. */
export function summarizeDiff(
  files: ReadonlyArray<{ path: string; additions: number; deletions: number }>,
  max = 20,
): string {
  if (files.length === 0) return 'No changes against the base branch.';
  const add = files.reduce((n, f) => n + f.additions, 0);
  const del = files.reduce((n, f) => n + f.deletions, 0);
  const list = files
    .slice(0, max)
    .map((f) => `${f.path} (+${f.additions} -${f.deletions})`)
    .join(', ');
  const more = files.length > max ? `, and ${files.length - max} more` : '';
  return `${files.length} file${files.length === 1 ? '' : 's'} changed (+${add} -${del}): ${list}${more}.`;
}

/** `text` trimmed to `max` characters (whole lines where it can). */
export function trimNotes(text: string, max = UNFINISHED_NOTES_MAX): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const nl = cut.lastIndexOf('\n');
  return `${(nl > max * 0.6 ? cut.slice(0, nl) : cut).trimEnd()}\n…`;
}

/**
 * The instruction a continuation run's Planner / Coder gets: where the
 * previous run stopped and that it continues on the same branch.
 */
export function continuationInstruction(d: Pick<UnfinishedDetails, 'branch' | 'saves'>): string {
  return (
    ` A previous run already worked on this task and ran out of turns before finishing (\`continuation\`).` +
    ` Its work is committed on branch \`${d.branch}\`, which is checked out in your workspace, and its pull request stays open.` +
    ' Continue from there: read the diff so far, keep what is good, and do only what is left.' +
    ' Do not start over or revert the earlier work unless it is wrong.'
  );
}

/** The `continuation` object a continuation run's input carries. */
export function continuationInput(d: UnfinishedDetails): {
  branch: string;
  attempt: number;
  maxContinuations: number;
  previousRunId: string;
  diffSoFar: string;
  previousNotes: string;
  pullRequest: string | null;
} {
  return {
    branch: d.branch,
    attempt: d.saves,
    maxContinuations: MAX_CONTINUATIONS,
    previousRunId: d.runId,
    diffSoFar: d.summary,
    previousNotes: d.notes,
    pullRequest: d.prUrl,
  };
}

/**
 * The PLAN_GAP text recorded when a task is handed back after its last
 * allowed continuation also ran out.
 */
export function unfinishedHandBackText(
  d: Pick<UnfinishedDetails, 'saves' | 'agentKind' | 'prNumber'>,
): string {
  const pr = d.prNumber != null ? `draft pull request #${d.prNumber}` : 'the run branch';
  return (
    `${PLAN_GAP_PREFIX}: the ${d.agentKind || 'Coder'} ran out of turns ${d.saves} runs in a row without finishing this task.` +
    ` The work so far is saved in ${pr}. The task is likely too big for one run: split it into smaller tasks.`
  );
}
