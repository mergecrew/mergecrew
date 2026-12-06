import { describe, expect, it } from 'vitest';
import { isPlanGapOutput } from '../src/plan-gap.js';

describe('isPlanGapOutput', () => {
  it('recognizes a Coder PLAN_GAP answer', () => {
    expect(isPlanGapOutput('PLAN_GAP: the prices need a browser')).toBe(true);
    expect(isPlanGapOutput('\n  PLAN_GAP: no store access')).toBe(true);
  });

  it('ignores other outputs', () => {
    expect(isPlanGapOutput('Implemented the plan. PLAN_GAP was not needed.')).toBe(false);
    expect(isPlanGapOutput({ verdict: 'approve' })).toBe(false);
    expect(isPlanGapOutput(null)).toBe(false);
  });
});
