import type { AgentDefinition, BudgetProfile, BudgetSpec, MergecrewConfig } from './lifecycle.js';

/**
 * Per-task budget profiles.
 *
 * A task picks a profile with a leading tag in its intent body:
 * `[research] Compare queue libraries`. The tag must name a
 * profile under `budgetProfiles:`; anything else (no tag, unknown tag)
 * falls back to the `default` profile when the lifecycle defines one,
 * or to no profile at all (agent budgets exactly as configured).
 *
 * The runner resolves the profile once per run (first step), records
 * it on `daily_runs.metadata.budgetProfile`, and applies it to every
 * step of that run.
 */

/** Reason prefix for steps / runs stopped by a profile's whole-run cap. */
export const RUN_BUDGET_EXHAUSTED = 'run_budget_exhausted';

const TAG_RE = /^\s*\[([A-Za-z0-9][A-Za-z0-9_-]*)\]/;

/** The leading `[tag]` of an intent body, lowercased, or null. */
export function parseIntentBudgetTag(body: string | null | undefined): string | null {
  if (!body) return null;
  const m = TAG_RE.exec(body);
  return m ? m[1]!.toLowerCase() : null;
}

export interface SelectedBudgetProfile {
  name: string;
  source: 'intent-tag' | 'default';
  /** A tag the intent carried that names no profile (fell back to default). */
  unknownTag?: string;
}

/**
 * Pick the profile for a run from the intent it works on. Returns null
 * when the lifecycle defines no profiles, or the intent's tag names
 * none and there is no `default` profile.
 */
export function selectBudgetProfile(
  cfg: Pick<MergecrewConfig, 'budgetProfiles'>,
  intentBody: string | null | undefined,
): SelectedBudgetProfile | null {
  const profiles = cfg.budgetProfiles ?? {};
  if (Object.keys(profiles).length === 0) return null;
  const tag = parseIntentBudgetTag(intentBody);
  if (tag && profiles[tag]) return { name: tag, source: 'intent-tag' };
  if (profiles.default) {
    return { name: 'default', source: 'default', ...(tag ? { unknownTag: tag } : {}) };
  }
  return null;
}

function overrideSpec(base: BudgetSpec | undefined, over: BudgetSpec | undefined): BudgetSpec | undefined {
  if (!over) return base;
  const merged: BudgetSpec = { ...(base ?? {}) };
  if (over.tokens !== undefined) merged.tokens = over.tokens;
  if (over.usd !== undefined) merged.usd = over.usd;
  return merged;
}

/**
 * The agent's `budget` / `runBudget` with the profile's override for
 * `agentRef` applied, per dimension. Shorthand `{ usd, tokens }` sets
 * both the per-step and the per-run cap. No profile, or no entry for
 * this agent: the agent's own budgets, unchanged.
 */
export function applyBudgetProfile(
  agentDef: Pick<AgentDefinition, 'budget' | 'runBudget'>,
  agentRef: string,
  profile: BudgetProfile | undefined,
): { budget?: BudgetSpec; runBudget?: BudgetSpec } {
  const over = profile?.agents?.[agentRef];
  if (!over) return { budget: agentDef.budget, runBudget: agentDef.runBudget };
  const shorthand =
    over.tokens !== undefined || over.usd !== undefined
      ? { ...(over.tokens !== undefined ? { tokens: over.tokens } : {}), ...(over.usd !== undefined ? { usd: over.usd } : {}) }
      : undefined;
  return {
    budget: overrideSpec(agentDef.budget, shorthand ?? over.budget),
    runBudget: overrideSpec(agentDef.runBudget, shorthand ?? over.runBudget),
  };
}

/**
 * What one model call counts against a token budget (#888): the tokens
 * that are new in this call, i.e. uncached input, cache writes and
 * output. Cache reads are not counted: they are the tools, system prompt
 * and conversation so far, re-sent every turn and read back from the
 * prompt cache, so counting them would charge the same history again on
 * every turn. Their cost is still in the USD figure, at the cache-read
 * rate. Thinking tokens are already part of output.
 *
 * USD budgets don't use this: they sum each call's `usd_estimate`, which
 * prices every bucket once at its own rate.
 */
export function budgetTokens(usage: {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens?: number | null;
}): number {
  return usage.inputTokens + (usage.cacheWriteTokens ?? 0) + usage.outputTokens;
}

/** True when `spent` reached the cap on any dimension the cap sets. */
export function runBudgetReached(cap: BudgetSpec | undefined, spent: { tokens: number; usd: number }): boolean {
  if (!cap) return false;
  if (cap.usd !== undefined && spent.usd >= cap.usd) return true;
  if (cap.tokens !== undefined && spent.tokens >= cap.tokens) return true;
  return false;
}
