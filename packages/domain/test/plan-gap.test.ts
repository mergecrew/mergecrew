import { describe, expect, it } from 'vitest';
import {
  isPlanGapOutput,
  withPlannerPlanGap,
  PLANNER_PLAN_GAP_INSTRUCTION,
} from '../src/plan-gap.js';

describe('isPlanGapOutput', () => {
  it('recognizes a Coder PLAN_GAP answer', () => {
    expect(isPlanGapOutput('PLAN_GAP: the prices need a browser')).toBe(true);
    expect(isPlanGapOutput('\n  PLAN_GAP: no store access')).toBe(true);
  });

  it('recognizes a Planner plan that is a PLAN_GAP', () => {
    expect(isPlanGapOutput({ planMarkdown: 'PLAN_GAP: prices need a browser' })).toBe(true);
    expect(isPlanGapOutput({ planMarkdown: '# Plan\n## Files to touch' })).toBe(false);
  });

  it('ignores other outputs', () => {
    expect(isPlanGapOutput('Implemented the plan. PLAN_GAP was not needed.')).toBe(false);
    expect(isPlanGapOutput({ verdict: 'approve' })).toBe(false);
    expect(isPlanGapOutput(null)).toBe(false);
  });
});

describe('withPlannerPlanGap', () => {
  it('adds the PLAN_GAP way out to a planner prompt that lacks it', () => {
    expect(withPlannerPlanGap('You are the Planner.')).toBe(
      `You are the Planner.\n\n${PLANNER_PLAN_GAP_INSTRUCTION}`,
    );
  });

  it('leaves a prompt that already mentions PLAN_GAP alone', () => {
    expect(withPlannerPlanGap('Answer PLAN_GAP: when blocked.')).toBe(
      'Answer PLAN_GAP: when blocked.',
    );
  });
});
