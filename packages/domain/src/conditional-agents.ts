import type { AgentDefinition, MergecrewConfig, RunWhenDef } from './lifecycle.js';
import { matchChangedPaths } from './path-glob.js';
import { resolveAgentByRef } from './stock-agents.js';

/**
 * Conditional agents and the review chain (specialist reviewers).
 *
 * Pure helpers shared by the orchestrator (which reviewer runs next)
 * and the runner (skip a step whose `runWhen` doesn't match; mark the
 * PR ready only once every applicable reviewer approved).
 */

const REVIEWER_KIND = 'Reviewer';

export type RunWhenDecision =
  | { run: true; matchedPaths: string[]; reason: string }
  | { run: false; matchedPaths: []; reason: string };

/**
 * Decide whether an agent with `runWhen` should run against the run's
 * changed paths. `changedPaths === null` means the diff could not be
 * computed: the agent runs (fail open), because skipping a safety
 * reviewer on an unknown diff is the expensive mistake.
 */
export function evaluateRunWhen(
  runWhen: RunWhenDef | undefined,
  changedPaths: readonly string[] | null,
): RunWhenDecision {
  if (!runWhen) return { run: true, matchedPaths: [], reason: 'no runWhen condition' };
  if (changedPaths === null) {
    return { run: true, matchedPaths: [], reason: 'changed paths unavailable; running to be safe' };
  }
  const matched = matchChangedPaths(runWhen.changedPaths, changedPaths);
  if (matched.length > 0) {
    const shown = matched.slice(0, 5).join(', ') + (matched.length > 5 ? `, +${matched.length - 5} more` : '');
    return { run: true, matchedPaths: matched, reason: `changed paths match runWhen: ${shown}` };
  }
  return {
    run: false,
    matchedPaths: [],
    reason:
      changedPaths.length === 0
        ? 'no changed paths in this run'
        : `none of the ${changedPaths.length} changed path(s) match runWhen.changedPaths`,
  };
}

/** Reviewer-kind agent refs a workflow lists, in order. */
export function workflowReviewerRefs(cfg: MergecrewConfig, workflowId: string): string[] {
  const wf = cfg.lifecycle?.workflows?.find((w) => w.id === workflowId);
  if (!wf) return [];
  return wf.agents.filter((ref) => resolveAgentByRef(cfg.agents, ref)?.kind === REVIEWER_KIND);
}

/**
 * Graph profiles (careful / custom): the reviewers that run after the
 * graph's own reviewer node approves. These are the workflow's
 * Reviewer-kind agents that aren't bound to a graph node, in the order
 * the workflow lists them.
 */
export function specialistReviewerRefs(
  cfg: MergecrewConfig,
  workflowId: string,
  graphNodeAgentRefs: Iterable<string>,
): string[] {
  const inGraph = new Set(graphNodeAgentRefs);
  return workflowReviewerRefs(cfg, workflowId).filter((ref) => !inGraph.has(ref));
}

/**
 * The reviewer to dispatch after `currentRef` approves, or null when the
 * review chain is done. A ref that isn't one of the specialists (the
 * graph's reviewer node) hands off to the first specialist.
 */
export function nextSpecialistReviewer(specialists: readonly string[], currentRef: string): string | null {
  const idx = specialists.indexOf(currentRef);
  return specialists[idx + 1] ?? null;
}

/**
 * Reviewers whose approval the PR still needs before it can be marked
 * ready, given which reviewers have approved the current diff. A
 * reviewer with a `runWhen` that doesn't match the changed paths is
 * not applicable and never blocks.
 */
export function reviewersStillPending(opts: {
  reviewerRefs: readonly string[];
  agents: Record<string, AgentDefinition> | undefined;
  changedPaths: readonly string[] | null;
  approvedRefs: ReadonlySet<string>;
}): string[] {
  return opts.reviewerRefs.filter((ref) => {
    if (opts.approvedRefs.has(ref)) return false;
    const def = resolveAgentByRef(opts.agents, ref);
    return evaluateRunWhen(def?.runWhen, opts.changedPaths).run;
  });
}
