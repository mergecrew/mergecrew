/**
 * Backlog mode: when a project's task queue is empty, a run writes
 * tickets on the issue tracker instead of improvising code.
 *
 * A Planner (or PM) step starts in backlog mode when nothing is queued
 * for the run, the project has an enabled GitHub Issues tracker, and the
 * project already has history (a prior changeset; a brand-new project
 * gets discovery mode instead). The step reads the mission, docs, code
 * and open issues, files a few well-scoped issues with
 * `tracker.create_issue`, and the run ends there: no Coder or Reviewer.
 *
 * Issues it files get the proposed label like any agent-filed issue and
 * wait for a maintainer, unless the project turned on the tracker
 * setting `queueBacklogIssues`: then they are also given the approval
 * label when filed and the issue sync queues them (same project and
 * repo, still subject to "Depends on" lines and the priority order).
 */

export const BACKLOG_MODE = 'backlog';

/**
 * Skills a backlog-mode step gets even when its lifecycle doesn't bind
 * them and its kind wouldn't otherwise receive them. Only backlog-mode
 * steps get them; every other step keeps the usual per-kind rules.
 */
export const BACKLOG_MODE_SKILLS: readonly string[] = [
  'tracker.list_issues',
  'tracker.create_issue',
];

/** What a backlog-mode step records on `agent_steps.output`. */
export interface BacklogModeOutput {
  mode: typeof BACKLOG_MODE;
  issues: BacklogIssue[];
  markdown: string;
}

export interface BacklogIssue {
  /** Issue number (GitHub) or id. */
  id: string;
  title: string;
  url: string | null;
}

/** True for the output a backlog-mode step records. */
export function isBacklogModeOutput(output: unknown): boolean {
  return (
    typeof output === 'object' &&
    output !== null &&
    (output as { mode?: unknown }).mode === BACKLOG_MODE
  );
}

/**
 * Should this Planner / PM step run in backlog mode? Only when the run
 * has nothing to work on (no queued task, none already taken by this run,
 * no instruction from the person who started it), the project has an
 * enabled GitHub Issues tracker that lets agents file issues, and the
 * project has history. Without history the step runs in discovery mode.
 */
export function backlogModeApplies(s: {
  queuedTasks: number;
  runHasTask: boolean;
  hasRunInstruction: boolean;
  hasIssueTracker: boolean;
  maxIssuesPerRun: number;
  priorChangesets: number;
}): boolean {
  return (
    s.queuedTasks === 0 &&
    !s.runHasTask &&
    !s.hasRunInstruction &&
    s.hasIssueTracker &&
    s.maxIssuesPerRun > 0 &&
    s.priorChangesets > 0
  );
}

/**
 * The skill's own output from a recorded tool call: the agent loop
 * records the executor's whole `{ output, brief }` result.
 */
function recordedSkillOutput(recorded: unknown): unknown {
  if (recorded && typeof recorded === 'object' && 'output' in recorded) {
    return (recorded as { output?: unknown }).output ?? null;
  }
  return recorded ?? null;
}

/**
 * The issues a backlog-mode step filed, from its successful
 * `tracker.create_issue` tool calls (their recorded outputs).
 */
export function backlogIssuesFromToolCalls(recorded: readonly unknown[]): BacklogIssue[] {
  const out: BacklogIssue[] = [];
  for (const rec of recorded) {
    const o = recordedSkillOutput(rec);
    if (typeof o !== 'object' || o === null) continue;
    const r = o as { id?: unknown; title?: unknown; url?: unknown };
    if (r.id === undefined || r.id === null || String(r.id).trim() === '') continue;
    out.push({
      id: String(r.id),
      title: typeof r.title === 'string' ? r.title : '',
      url: typeof r.url === 'string' && r.url ? r.url : null,
    });
  }
  return out;
}

/** The run's title once a backlog-mode step finished. */
export function backlogRunTitle(filed: number): string {
  if (filed <= 0) return 'Backlog check: no new issues filed';
  return `Wrote ${filed} backlog issue${filed === 1 ? '' : 's'}`;
}

/** The run's title while a backlog-mode step works. */
export const BACKLOG_RUN_TITLE_PENDING = 'Writing backlog issues';

/**
 * Is this recorded `tracker.create_issue` output the filing of issue
 * `number` on `repoFullName` with the approval label on it? Agents can
 * only put the approval label on an issue they file in backlog mode with
 * `queueBacklogIssues` on (`issueLabels` strips it otherwise), so the
 * issue sync uses this, over the project's own tool calls, to tell a
 * backlog issue it may queue from any other App-labelled issue.
 */
export function isQueuedBacklogFiling(
  recorded: unknown,
  want: { repoFullName: string; number: number; approvalLabel: string },
): boolean {
  const output = recordedSkillOutput(recorded);
  if (typeof output !== 'object' || output === null) return false;
  const o = output as { id?: unknown; url?: unknown; labels?: unknown };
  if (String(o.id ?? '') !== String(want.number)) return false;
  const url = typeof o.url === 'string' ? o.url.toLowerCase() : '';
  const expected = `github.com/${want.repoFullName.trim().toLowerCase()}/issues/${want.number}`;
  if (!url.endsWith(expected)) return false;
  const approval = want.approvalLabel.trim().toLowerCase();
  return (
    Array.isArray(o.labels) &&
    o.labels.some((l) => typeof l === 'string' && l.trim().toLowerCase() === approval)
  );
}
