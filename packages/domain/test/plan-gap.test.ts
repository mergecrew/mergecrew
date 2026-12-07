import { describe, expect, it } from 'vitest';
import {
  isPlanGapOutput,
  planGapText,
  withPlannerPlanGap,
  PLANNER_PLAN_GAP_INSTRUCTION,
  PLANNER_PINNED_TESTS_INSTRUCTION,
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
  it('adds the PLAN_GAP way out and the pinned-tests rule to a planner prompt', () => {
    expect(withPlannerPlanGap('You are the Planner.')).toBe(
      `You are the Planner.\n\n${PLANNER_PLAN_GAP_INSTRUCTION}\n\n${PLANNER_PINNED_TESTS_INSTRUCTION}`,
    );
  });

  it('adds only the pinned-tests rule when the prompt already mentions PLAN_GAP', () => {
    expect(withPlannerPlanGap('Answer PLAN_GAP: when blocked.')).toBe(
      `Answer PLAN_GAP: when blocked.\n\n${PLANNER_PINNED_TESTS_INSTRUCTION}`,
    );
  });

  it('adds nothing twice', () => {
    const once = withPlannerPlanGap('You are the Planner.');
    expect(withPlannerPlanGap(once)).toBe(once);
  });
});

describe('planGapText', () => {
  it("returns a Coder's or Planner's PLAN_GAP text, trimmed", () => {
    expect(planGapText('  PLAN_GAP: no store access\n')).toBe('PLAN_GAP: no store access');
    expect(planGapText({ planMarkdown: 'PLAN_GAP: needs a browser' })).toBe(
      'PLAN_GAP: needs a browser',
    );
  });

  it('is null for anything else', () => {
    expect(planGapText('Implemented the plan.')).toBeNull();
    expect(planGapText({ planMarkdown: '# Plan' })).toBeNull();
    expect(planGapText(undefined)).toBeNull();
  });
});
