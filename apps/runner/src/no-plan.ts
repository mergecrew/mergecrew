import { contextPathsInstruction, type ClaimedIntent } from './intent-claim.js';

/**
 * Plan and code in one step. A budget profile can start a run on a
 * workflow without a Planner (`budgetProfiles.<name>.workflow`); there
 * the Coder takes the task itself and gets the task text where it
 * normally gets the plan.
 */

/** `mode` on the Coder's input when there is no plan. */
export const NO_PLAN_MODE = 'no-plan';

/** Appended to the Coder's system prompt in no-plan mode. */
export const CODER_NO_PLAN_NOTE = [
  'No plan for this run: no Planner ran, so there is no separate plan.',
  'Ignore what these instructions say about following a plan, its "Files to touch" lists and PLAN_GAP.',
  'Read the task (`task` in your input), decide the minimal change, then make it: implement it with your tools, run the checks that apply, and commit when complete.',
  'Keep the change small and within the task.',
].join('\n');

/** The Coder's system prompt with the no-plan note. */
export function withNoPlanNote(systemPrompt: string): string {
  return `${systemPrompt.trimEnd()}\n\n${CODER_NO_PLAN_NOTE}`;
}

interface ReviewerFeedback {
  reasoning: string;
  requestedChanges: string[];
}

/**
 * The Coder's input in no-plan mode: the task (body and picked context)
 * in place of the plan, plus the reviewer's feedback on a loop-back
 * round. Without a task (it was cancelled before the claim) the Coder is
 * told there is nothing to do.
 */
export function noPlanCoderInput(opts: {
  runId: string;
  agentRef: string;
  task: ClaimedIntent | null;
  carefulReviewerFeedback?: ReviewerFeedback | null;
}): Record<string, unknown> {
  const { runId, agentRef, task, carefulReviewerFeedback } = opts;
  if (!task) {
    return {
      runId,
      agentRef,
      mode: NO_PLAN_MODE,
      instruction:
        'No task is queued for this run. Make no changes and reply that there was nothing to do.',
    };
  }
  return {
    runId,
    agentRef,
    mode: NO_PLAN_MODE,
    instruction:
      `You are the ${agentRef} coder. There is no separate plan: read the task (\`task\`), decide the minimal change, then make it.` +
      contextPathsInstruction(task.contextPaths),
    task: { id: task.id, body: task.body },
    ...(task.contextPaths.length > 0 ? { contextPaths: task.contextPaths } : {}),
    ...(carefulReviewerFeedback ? { carefulReviewerFeedback } : {}),
  };
}
