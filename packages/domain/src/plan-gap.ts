/**
 * A Planner that finds the task can't be done with what the run has, or
 * a Coder that can't carry out the plan, stops and answers with a message
 * starting `PLAN_GAP:`. With nothing committed there is nothing to code
 * or review, so the chain ends there.
 */
export const PLAN_GAP_PREFIX = 'PLAN_GAP';

/**
 * The Planner's way out, added to every Planner prompt that doesn't
 * mention PLAN_GAP (built-in and custom), so a task that can't finish is
 * stopped before any Coder money is spent.
 */
export const PLANNER_PLAN_GAP_INSTRUCTION = [
  "If the task can't be done with what this run has (data only reachable from sites that refuse your fetches, access or hardware you don't have, a decision only the owner can make), don't plan around it.",
  "Reply instead with a single message starting `PLAN_GAP:` that says what is missing and who could provide it. No Coder runs after a PLAN_GAP, so nothing is spent on work that can't finish.",
].join('\n');

/**
 * Tests that record exact values (snapshots, hashes, counts per sample)
 * must change whenever the output they pin changes. A plan that marks
 * them "do not touch" can't be carried out, and the Coder stops.
 */
export const PLANNER_PINNED_TESTS_HEADING = 'Tests that pin values:';
export const PLANNER_PINNED_TESTS_INSTRUCTION = [
  PLANNER_PINNED_TESTS_HEADING,
  'Before you list files not to touch, look for tests that assert exact values your change will alter (snapshots, hashes, per-sample counts or ids).',
  'Put those tests under "Files to touch" with the instruction to re-pin them to the new values, and never to weaken or delete an assertion. If the task forbids touching such a test, that is a PLAN_GAP: say which test and why.',
].join('\n');

/**
 * `prompt` with the Planner's standing instructions appended: the PLAN_GAP
 * way out (unless the prompt already mentions PLAN_GAP) and the rule for
 * tests that pin values (unless already there).
 */
export function withPlannerPlanGap(prompt: string): string {
  let out = prompt.trimEnd();
  if (!out.includes(PLAN_GAP_PREFIX)) out = `${out}\n\n${PLANNER_PLAN_GAP_INSTRUCTION}`;
  if (!out.includes(PLANNER_PINNED_TESTS_HEADING))
    out = `${out}\n\n${PLANNER_PINNED_TESTS_INSTRUCTION}`;
  return out;
}

/**
 * Coders sometimes write throwaway probe tests to read real values (for
 * instance to re-pin a test). Left in the workspace they get committed.
 */
export const CODER_SCRATCH_FILES_HEADING = 'Scratch files:';
export const CODER_SCRATCH_FILES_INSTRUCTION = [
  CODER_SCRATCH_FILES_HEADING,
  'Scratch or probe files you create to inspect values (a throwaway test, a printout) must be deleted with repo.delete_file before you commit. Never commit one, not even emptied or skipped.',
].join('\n');

/** Agent kinds that write code and get `CODER_SCRATCH_FILES_INSTRUCTION`. */
export const SCRATCH_FILE_RULE_KINDS: readonly string[] = [
  'Coder',
  'BackendEngineer',
  'FrontendEngineer',
];

/**
 * A Reviewer judges the pull request's own changes. Asking for changes
 * to a file the pull request doesn't touch (already on the base branch)
 * stalls the review loop: the Coder's fix wouldn't belong in this PR.
 */
export const REVIEWER_DIFF_SCOPE_HEADING = 'Judge the diff, not the repo:';
export const REVIEWER_DIFF_SCOPE_INSTRUCTION = [
  REVIEWER_DIFF_SCOPE_HEADING,
  "Judge the pull request's diff against its base. A problem in a file the pull request doesn't touch is a note in your reasoning, not a reason to request changes; you may suggest a follow-up issue for it.",
].join('\n');

/**
 * `prompt` with the standing rules for its agent kind appended (each
 * unless the prompt already has it): the scratch-file rule for code
 * writing kinds, the diff-scope rule for reviewers. Other kinds get
 * `prompt` unchanged.
 */
export function withKindStandingRules(kind: string, prompt: string): string {
  if (SCRATCH_FILE_RULE_KINDS.includes(kind) && !prompt.includes(CODER_SCRATCH_FILES_HEADING)) {
    return `${prompt.trimEnd()}\n\n${CODER_SCRATCH_FILES_INSTRUCTION}`;
  }
  if (kind === 'Reviewer' && !prompt.includes(REVIEWER_DIFF_SCOPE_HEADING)) {
    return `${prompt.trimEnd()}\n\n${REVIEWER_DIFF_SCOPE_INSTRUCTION}`;
  }
  return prompt;
}

/**
 * True when a step's output is a `PLAN_GAP:` answer: a Coder's final text,
 * or a Planner's plan (`{ planMarkdown }`) that is one.
 */
export function isPlanGapOutput(output: unknown): boolean {
  const text =
    typeof output === 'string'
      ? output
      : typeof output === 'object' && output !== null
        ? (output as { planMarkdown?: unknown }).planMarkdown
        : undefined;
  return typeof text === 'string' && text.trimStart().startsWith(PLAN_GAP_PREFIX);
}

/**
 * The text of a `PLAN_GAP:` answer (a Coder's final text or a Planner's
 * `planMarkdown`), trimmed; null when the output isn't one.
 */
export function planGapText(output: unknown): string | null {
  if (!isPlanGapOutput(output)) return null;
  const text =
    typeof output === 'string' ? output : (output as { planMarkdown: string }).planMarkdown;
  return text.trim();
}
