/**
 * Cost and prompt-cache metrics for runs, as the API returns them
 * (apps/api/src/modules/run/run-cost.ts has the formulas), and the
 * wording the runs list, run page and efficiency tiles use. Kept free
 * of `@/` imports so vitest can load it directly.
 */

export type CostSummary = {
  totalUsd: number;
  calls: number;
  input: { uncached: number; cacheWrite: number; cacheRead: number; total: number };
  outputTokens: number;
  /** cache read ÷ total input, 0..1; null with no input. */
  cacheHitShare: number | null;
  webSearches: number;
  webSearchUsd: number;
  mergedPrs: number;
  costPerMergedPrUsd: number | null;
};

export type AgentCost = CostSummary & { agent: string; agentKind: string; steps: number };

export type RunCostMetrics = CostSummary & {
  runId: string;
  agents: AgentCost[];
  steps: Array<CostSummary & { stepId: string; agentKind: string; agentRef: string | null; status: string }>;
};

export type Efficiency = CostSummary & {
  runs: number;
  requested: number;
  avgCostPerRunUsd: number | null;
  runsWithMergedPr: number;
  since: string | null;
};

function usd(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (n > 0 && n < 0.01) return '<$0.01';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "85%", "<1%", or "—" when there was no input. */
export function formatShare(share: number | null | undefined): string {
  if (typeof share !== 'number' || !Number.isFinite(share)) return '—';
  if (share > 0 && share < 0.005) return '<1%';
  return `${Math.round(share * 100)}%`;
}

/** "1.2M", "34k", "980". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

/** The short line under a run's cost in the runs list: "cache 85% · 12 calls". */
export function costLine(c: CostSummary | null | undefined): string | null {
  if (!c || c.calls === 0) return null;
  const parts = [`cache ${formatShare(c.cacheHitShare)}`, `${c.calls} ${c.calls === 1 ? 'call' : 'calls'}`];
  if (c.webSearches > 0) parts.push(`${c.webSearches} ${c.webSearches === 1 ? 'search' : 'searches'}`);
  return parts.join(' · ');
}

/** The runs list cost tooltip: every number behind the cost, one per line. */
export function costTooltip(c: CostSummary | null | undefined): string | undefined {
  if (!c || c.calls === 0) return undefined;
  const lines = [
    `${usd(c.totalUsd)} over ${c.calls} LLM ${c.calls === 1 ? 'call' : 'calls'}`,
    `Input ${formatTokens(c.input.total)}: ${formatTokens(c.input.uncached)} uncached, ${formatTokens(c.input.cacheWrite)} cache write, ${formatTokens(c.input.cacheRead)} cache read`,
    `Cache hit share ${formatShare(c.cacheHitShare)} (cache read ÷ input)`,
    `Output ${formatTokens(c.outputTokens)}`,
  ];
  if (c.webSearches > 0) lines.push(`${c.webSearches} web searches (${usd(c.webSearchUsd)} of the cost)`);
  if (c.costPerMergedPrUsd !== null) lines.push(`${usd(c.costPerMergedPrUsd)} per merged PR`);
  return lines.join('\n');
}

/** Segments of the input bar: share of input per bucket, summing to 1 (empty with no input). */
export function inputSegments(
  c: Pick<CostSummary, 'input'>,
): Array<{ key: 'uncached' | 'cacheWrite' | 'cacheRead'; label: string; tokens: number; share: number }> {
  const { uncached, cacheWrite, cacheRead, total } = c.input;
  if (total <= 0) return [];
  return [
    { key: 'cacheRead' as const, label: 'Cache read', tokens: cacheRead, share: cacheRead / total },
    { key: 'cacheWrite' as const, label: 'Cache write', tokens: cacheWrite, share: cacheWrite / total },
    { key: 'uncached' as const, label: 'Uncached', tokens: uncached, share: uncached / total },
  ];
}

/** The efficiency tiles: last N runs' average cost, cost per merged PR and cache hit share. */
export function efficiencyTiles(e: Efficiency): Array<{ k: string; v: string; n: string }> {
  const runs = `${e.runs} ${e.runs === 1 ? 'run' : 'runs'}`;
  return [
    { k: 'Avg cost per run', v: usd(e.avgCostPerRunUsd), n: `Last ${runs}, ${usd(e.totalUsd)} in all` },
    {
      k: 'Cost per merged PR',
      v: usd(e.costPerMergedPrUsd),
      n: e.mergedPrs > 0 ? `${e.mergedPrs} merged ${e.mergedPrs === 1 ? 'PR' : 'PRs'} in ${runs}` : `No merged PRs in ${runs}`,
    },
    {
      k: 'Cache hit share',
      v: formatShare(e.cacheHitShare),
      n: `${formatTokens(e.input.cacheRead)} of ${formatTokens(e.input.total)} input tokens from cache`,
    },
  ];
}

/** One sentence under the efficiency tiles saying how the numbers are worked out. */
export const EFFICIENCY_NOTE =
  'Over the last runs that ended. Cost per merged PR divides all their cost, failed runs included, by the PRs that merged. Cache hit share is cache-read input tokens over all input tokens.';
