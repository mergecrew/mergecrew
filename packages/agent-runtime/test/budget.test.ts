import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '../src/budget.js';

const turn = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
});

describe('BudgetTracker', () => {
  it('is exhausted once spend reaches a cap', () => {
    const b = new BudgetTracker({ usd: 1 });
    b.add(turn(10, 0), 0.5);
    expect(b.exhausted()).toEqual({ exhausted: false });
    b.add(turn(10, 0), 0.5);
    expect(b.exhausted()).toEqual({ exhausted: true, reason: 'usd' });
  });

  it('a zero cap (a run or agent budget already used up) is exhausted, not unlimited', () => {
    expect(new BudgetTracker({ usd: 0 }).exhausted()).toEqual({ exhausted: true, reason: 'usd' });
    expect(new BudgetTracker({ tokens: 0, usd: 3 }).exhausted()).toEqual({ exhausted: true, reason: 'tokens' });
  });

  it('no spec means no cap', () => {
    const b = new BudgetTracker(undefined);
    b.add(turn(1e9, 0), 1e6);
    expect(b.exhausted()).toEqual({ exhausted: false });
  });

  it('counts each cached token once: cache reads of the re-sent conversation are not added again', () => {
    // A 3-turn conversation with prompt caching: each turn re-sends the
    // whole history, which is read back from the cache.
    const b = new BudgetTracker({ tokens: 50_000 });
    b.add(turn(200, 300, 0, 10_000), 0); // first turn writes the 10k prefix
    b.add(turn(150, 300, 10_200, 300), 0); // reads it back, writes the new part
    b.add(turn(100, 300, 10_500, 450), 0);
    // New tokens: uncached input + cache writes + output, per turn.
    expect(b.snapshot().tokens).toBe(200 + 10_000 + 300 + (150 + 300 + 300) + (100 + 450 + 300));
    expect(b.exhausted()).toEqual({ exhausted: false });
    // Counting totalTokens would have charged the history three times.
    const naive = [turn(200, 300, 0, 10_000), turn(150, 300, 10_200, 300), turn(100, 300, 10_500, 450)].reduce(
      (s, t) => s + t.totalTokens,
      0,
    );
    expect(naive).toBeGreaterThan(b.snapshot().tokens * 2);
  });

  it('USD is the sum of the per-call cost it is given', () => {
    const b = new BudgetTracker({ usd: 10 });
    b.add(turn(100, 100, 50_000, 0), 0.0123);
    b.add(turn(100, 100, 50_000, 0), 0.0456);
    expect(b.snapshot().usd).toBeCloseTo(0.0579, 10);
  });
});
