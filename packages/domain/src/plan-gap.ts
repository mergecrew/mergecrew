/**
 * A Coder that can't carry out the plan stops and answers with a message
 * starting `PLAN_GAP:` (see the Coder's instructions in agent-runtime).
 * With nothing committed, a Reviewer has nothing to review, so the review
 * loop would only send the Coder back to the same gap.
 */
export const PLAN_GAP_PREFIX = 'PLAN_GAP';

/** True when a step's output is a Coder's `PLAN_GAP:` answer. */
export function isPlanGapOutput(output: unknown): boolean {
  return typeof output === 'string' && output.trimStart().startsWith(PLAN_GAP_PREFIX);
}
