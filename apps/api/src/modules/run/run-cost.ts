/**
 * Cost and prompt-cache numbers for runs, from stored usage. Pure so the
 * formulas are tested with synthetic rows.
 *
 * Source: `llm_invocations`, one row per model call, written by the
 * runner with the call's USD cost already priced (common/spend.ts). The
 * same rows back every spend figure in the UI and the budget caps, so a
 * run's total here equals the cost shown on the runs list.
 *
 * Formulas (per run, or summed over a set of runs):
 *
 *   total cost       = Σ usd_estimate
 *                      (token cost at the model's price, cache reads and
 *                      writes at their own rates, plus server-side web
 *                      search fees, which the runtime adds to the call
 *                      that made the searches)
 *   LLM calls        = number of rows
 *   uncached input   = Σ input_tokens        (the prompt not served from or written to the cache)
 *   cache write      = Σ cache_write_tokens
 *   cache read       = Σ cache_read_tokens
 *   total input      = uncached + cache write + cache read
 *   cache hit share  = cache read ÷ total input   (null when there was no input)
 *   output           = Σ output_tokens
 *   web searches     = tool calls named `web.search` in the run's steps
 *   web search cost  = web searches × $0.01 (Anthropic's per-search fee;
 *                      already inside total cost, shown for scale)
 *   cost per merged PR = total cost ÷ merged PRs  (null when none merged)
 *
 * Over several runs (the efficiency summary) the shares and per-PR cost
 * are ratios of sums, not averages of per-run ratios: every dollar and
 * every token counts once, including runs that merged nothing.
 */

export const WEB_SEARCH_SKILL = 'web.search';
/** Anthropic bills server-side web search at $10 per 1,000 searches. */
export const WEB_SEARCH_USD_PER_SEARCH = 0.01;

export interface UsageTotals {
  usd: number;
  calls: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export const ZERO_USAGE: UsageTotals = {
  usd: 0,
  calls: 0,
  inputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
};

export function addUsage(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    usd: a.usd + b.usd,
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** A Prisma `groupBy` row over llm_invocations (`_sum` + `_count`) as totals. */
export function usageFromGroup(g: {
  _sum: {
    usdEstimate?: unknown;
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
  };
  _count?: { _all: number } | number;
}): UsageTotals {
  const n = (v: unknown) => {
    const x = Number(v ?? 0);
    return Number.isFinite(x) ? x : 0;
  };
  return {
    usd: n(g._sum.usdEstimate),
    calls: typeof g._count === 'number' ? g._count : (g._count?._all ?? 0),
    inputTokens: n(g._sum.inputTokens),
    cacheWriteTokens: n(g._sum.cacheWriteTokens),
    cacheReadTokens: n(g._sum.cacheReadTokens),
    outputTokens: n(g._sum.outputTokens),
  };
}

export interface InputSplit {
  uncached: number;
  cacheWrite: number;
  cacheRead: number;
  total: number;
}

export interface CostSummary {
  totalUsd: number;
  calls: number;
  input: InputSplit;
  outputTokens: number;
  /** cache read ÷ total input, 0..1; null when there was no input. */
  cacheHitShare: number | null;
  webSearches: number;
  webSearchUsd: number;
  mergedPrs: number;
  /** total cost ÷ merged PRs; null when nothing merged. */
  costPerMergedPrUsd: number | null;
}

/** Ratio, or null when the denominator is 0. */
function share(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

export function costSummary(u: UsageTotals, extra: { webSearches?: number; mergedPrs?: number } = {}): CostSummary {
  const total = u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens;
  const webSearches = extra.webSearches ?? 0;
  const mergedPrs = extra.mergedPrs ?? 0;
  return {
    totalUsd: u.usd,
    calls: u.calls,
    input: { uncached: u.inputTokens, cacheWrite: u.cacheWriteTokens, cacheRead: u.cacheReadTokens, total },
    outputTokens: u.outputTokens,
    cacheHitShare: share(u.cacheReadTokens, total),
    webSearches,
    webSearchUsd: webSearches * WEB_SEARCH_USD_PER_SEARCH,
    mergedPrs,
    costPerMergedPrUsd: mergedPrs > 0 ? u.usd / mergedPrs : null,
  };
}

export interface StepCost extends CostSummary {
  stepId: string;
  agentKind: string;
  agentRef: string | null;
  status: string;
}

export interface AgentCost extends CostSummary {
  /** The agent ref when steps carry one, else the kind. */
  agent: string;
  agentKind: string;
  steps: number;
}

/**
 * Per step and per agent, for the run page. Steps without model calls
 * are listed with zero cost; usage rows whose step isn't in the run's
 * steps (shouldn't happen) are folded into an "other" agent so the
 * per-agent costs still add up to the run's total.
 */
export function costByStep(
  steps: Array<{ id: string; agentKind: string; status: string; input: unknown }>,
  usageByStep: Map<string, UsageTotals>,
  searchesByStep: Map<string, number>,
): { steps: StepCost[]; agents: AgentCost[] } {
  const known = new Set(steps.map((s) => s.id));
  const stepCosts: StepCost[] = steps.map((s) => {
    const ref = (s.input as { agentRef?: unknown } | null)?.agentRef;
    return {
      stepId: s.id,
      agentKind: s.agentKind,
      agentRef: typeof ref === 'string' ? ref : null,
      status: s.status,
      ...costSummary(usageByStep.get(s.id) ?? ZERO_USAGE, { webSearches: searchesByStep.get(s.id) ?? 0 }),
    };
  });

  const byAgent = new Map<string, { kind: string; steps: number; usage: UsageTotals; searches: number }>();
  const bump = (agent: string, kind: string, usage: UsageTotals, searches: number, steps: number) => {
    const cur = byAgent.get(agent) ?? { kind, steps: 0, usage: ZERO_USAGE, searches: 0 };
    byAgent.set(agent, {
      kind: cur.kind,
      steps: cur.steps + steps,
      usage: addUsage(cur.usage, usage),
      searches: cur.searches + searches,
    });
  };
  for (const s of steps) {
    const c = stepCosts.find((x) => x.stepId === s.id)!;
    bump(c.agentRef ?? s.agentKind, s.agentKind, usageByStep.get(s.id) ?? ZERO_USAGE, searchesByStep.get(s.id) ?? 0, 1);
  }
  for (const [stepId, usage] of usageByStep) {
    if (!known.has(stepId)) bump('other', 'other', usage, 0, 0);
  }
  const agents: AgentCost[] = [...byAgent.entries()]
    .map(([agent, a]) => ({
      agent,
      agentKind: a.kind,
      steps: a.steps,
      ...costSummary(a.usage, { webSearches: a.searches }),
    }))
    .sort((a, b) => b.totalUsd - a.totalUsd || a.agent.localeCompare(b.agent));
  return { steps: stepCosts, agents };
}

export interface EfficiencySummary extends CostSummary {
  /** Runs counted (the last N that ended). */
  runs: number;
  /** total cost ÷ runs; null with no runs. */
  avgCostPerRunUsd: number | null;
  /** Runs with at least one merged PR. */
  runsWithMergedPr: number;
}

/** The efficiency summary over a set of runs: ratios of sums. */
export function efficiencySummary(
  runs: Array<{ usage: UsageTotals; webSearches: number; mergedPrs: number }>,
): EfficiencySummary {
  const usage = runs.reduce((acc, r) => addUsage(acc, r.usage), ZERO_USAGE);
  const webSearches = runs.reduce((a, r) => a + r.webSearches, 0);
  const mergedPrs = runs.reduce((a, r) => a + r.mergedPrs, 0);
  return {
    runs: runs.length,
    avgCostPerRunUsd: share(usage.usd, runs.length),
    runsWithMergedPr: runs.filter((r) => r.mergedPrs > 0).length,
    ...costSummary(usage, { webSearches, mergedPrs }),
  };
}

/** Merged PRs among a run's PRs: GitHub's state when known, else what mergecrew recorded. */
export function mergedPrCount(prs: Array<{ state: string | null; changesetStatus?: string }>): number {
  return prs.filter((p) =>
    p.state ? p.state === 'merged' : p.changesetStatus === 'promoted' || p.changesetStatus === 'rolled_back',
  ).length;
}
