/**
 * How a workflow run and a daily run end, worked out from their steps.
 * Pure functions so the rules are tested without a database.
 *
 * A step is required unless it sits on a `lenient` fan-in node of the
 * project's graph and at least one other agent on that node finished
 * (a lenient stage succeeds if any of its agents did). Everything else —
 * every step in a fast/legacy workflow, every step on a strict node,
 * every single-agent node — is required.
 */

export type TerminalStatus = 'done' | 'failed' | 'cancelled';

export const TERMINAL_STATUSES: readonly string[] = ['done', 'failed', 'cancelled'];

export interface StepOutcomeLike {
  id?: string;
  status: string;
  failureReason: string | null;
  graphNodeKey: string | null;
}

export interface WorkflowOutcome {
  status: TerminalStatus;
  /** The first required step that failed (or was cancelled), if any. */
  failedStep: StepOutcomeLike | null;
}

/**
 * Final status of a workflow run whose steps are all terminal.
 *
 * - `failed` when any required step failed;
 * - `cancelled` when a required step was cancelled and none failed;
 * - `done` otherwise (no steps at all counts as done: nothing failed).
 */
export function workflowOutcome(
  steps: StepOutcomeLike[],
  lenientNodes: ReadonlySet<string> = new Set(),
): WorkflowOutcome {
  const doneOnNode = new Map<string, number>();
  for (const s of steps) {
    if (s.status === 'done' && s.graphNodeKey) {
      doneOnNode.set(s.graphNodeKey, (doneOnNode.get(s.graphNodeKey) ?? 0) + 1);
    }
  }
  const required = (s: StepOutcomeLike): boolean =>
    !(s.graphNodeKey && lenientNodes.has(s.graphNodeKey) && (doneOnNode.get(s.graphNodeKey) ?? 0) > 0);

  const failed = steps.find((s) => s.status === 'failed' && required(s));
  if (failed) return { status: 'failed', failedStep: failed };
  const cancelled = steps.find((s) => s.status === 'cancelled' && required(s));
  if (cancelled) return { status: 'cancelled', failedStep: cancelled };
  return { status: 'done', failedStep: null };
}

/**
 * Final status of a daily run from its workflow runs, all terminal.
 * A run that some other path already ended as `failed` or `cancelled`
 * (a person cancelling it, the whole-run budget, the stuck-run
 * watchdog) keeps that status: finishing the last step afterwards must
 * not turn it back into `done`.
 */
export function runOutcome(
  currentRunStatus: string,
  workflowStatuses: string[],
): TerminalStatus {
  if (currentRunStatus === 'cancelled' || currentRunStatus === 'failed') return currentRunStatus;
  if (workflowStatuses.includes('failed')) return 'failed';
  if (workflowStatuses.includes('cancelled')) return 'cancelled';
  return 'done';
}
