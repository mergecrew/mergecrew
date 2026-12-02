import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '../src/budget.js';

describe('BudgetTracker', () => {
  it('is exhausted once spend reaches a cap', () => {
    const b = new BudgetTracker({ usd: 1 });
    b.add({ totalTokens: 10 }, 0.5);
    expect(b.exhausted()).toEqual({ exhausted: false });
    b.add({ totalTokens: 10 }, 0.5);
    expect(b.exhausted()).toEqual({ exhausted: true, reason: 'usd' });
  });

  it('a zero cap (a run or agent budget already used up) is exhausted, not unlimited', () => {
    expect(new BudgetTracker({ usd: 0 }).exhausted()).toEqual({ exhausted: true, reason: 'usd' });
    expect(new BudgetTracker({ tokens: 0, usd: 3 }).exhausted()).toEqual({ exhausted: true, reason: 'tokens' });
  });

  it('no spec means no cap', () => {
    const b = new BudgetTracker(undefined);
    b.add({ totalTokens: 1e9 }, 1e6);
    expect(b.exhausted()).toEqual({ exhausted: false });
  });
});
