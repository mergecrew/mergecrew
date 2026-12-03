import { describe, expect, it } from 'vitest';
import {
  costLine,
  costTooltip,
  efficiencyTiles,
  formatShare,
  formatTokens,
  inputSegments,
  type CostSummary,
  type Efficiency,
} from '../src/lib/run-cost';

const cached: CostSummary = {
  totalUsd: 0.1347,
  calls: 4,
  input: { uncached: 6_000, cacheWrite: 40_000, cacheRead: 124_500, total: 170_500 },
  outputTokens: 3_200,
  cacheHitShare: 124_500 / 170_500,
  webSearches: 2,
  webSearchUsd: 0.02,
  mergedPrs: 1,
  costPerMergedPrUsd: 0.1347,
};

const cold: CostSummary = {
  ...cached,
  totalUsd: 0.3693,
  input: { uncached: 176_500, cacheWrite: 0, cacheRead: 0, total: 176_500 },
  cacheHitShare: 0,
  webSearches: 0,
  webSearchUsd: 0,
  mergedPrs: 0,
  costPerMergedPrUsd: null,
};

describe('formatting', () => {
  it('formats shares and token counts', () => {
    expect(formatShare(0.7302)).toBe('73%');
    expect(formatShare(0.001)).toBe('<1%');
    expect(formatShare(0)).toBe('0%');
    expect(formatShare(null)).toBe('—');
    expect(formatTokens(980)).toBe('980');
    expect(formatTokens(1_500)).toBe('1.5k');
    expect(formatTokens(170_500)).toBe('171k');
    expect(formatTokens(2_340_000)).toBe('2.3M');
  });
});

describe('runs list cost line and tooltip', () => {
  it('summarizes the cache and calls under the cost', () => {
    expect(costLine(cached)).toBe('cache 73% · 4 calls · 2 searches');
    expect(costLine(cold)).toBe('cache 0% · 4 calls');
    expect(costLine({ ...cold, calls: 0 })).toBeNull();
    expect(costLine(undefined)).toBeNull();
  });

  it('spells out every number behind the cost', () => {
    expect(costTooltip(cached)).toBe(
      [
        '$0.13 over 4 LLM calls',
        'Input 171k: 6.0k uncached, 40k cache write, 125k cache read',
        'Cache hit share 73% (cache read ÷ input)',
        'Output 3.2k',
        '2 web searches ($0.02 of the cost)',
        '$0.13 per merged PR',
      ].join('\n'),
    );
    expect(costTooltip(cold)).not.toMatch(/merged PR|web searches/);
  });
});

describe('inputSegments', () => {
  it('splits input into buckets that add up to all of it', () => {
    const segs = inputSegments(cached);
    expect(segs.map((s) => s.key)).toEqual(['cacheRead', 'cacheWrite', 'uncached']);
    expect(segs.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1, 10);
    expect(segs.reduce((a, s) => a + s.tokens, 0)).toBe(cached.input.total);
    expect(inputSegments({ input: { uncached: 0, cacheWrite: 0, cacheRead: 0, total: 0 } })).toEqual([]);
  });
});

describe('efficiencyTiles', () => {
  it('shows average cost, cost per merged PR and cache hit share', () => {
    const e: Efficiency = {
      ...cached,
      totalUsd: 12.5,
      runs: 10,
      requested: 20,
      avgCostPerRunUsd: 1.25,
      mergedPrs: 4,
      runsWithMergedPr: 4,
      costPerMergedPrUsd: 3.125,
      since: '2026-11-20T00:00:00Z',
    };
    expect(efficiencyTiles(e)).toEqual([
      { k: 'Avg cost per run', v: '$1.25', n: 'Last 10 runs, $12.50 in all' },
      { k: 'Cost per merged PR', v: '$3.13', n: '4 merged PRs in 10 runs' },
      { k: 'Cache hit share', v: '73%', n: '125k of 171k input tokens from cache' },
    ]);
    expect(efficiencyTiles({ ...e, mergedPrs: 0, costPerMergedPrUsd: null })[1]).toEqual({
      k: 'Cost per merged PR',
      v: '—',
      n: 'No merged PRs in 10 runs',
    });
  });
});
