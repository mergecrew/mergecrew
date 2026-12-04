import { describe, expect, it } from 'vitest';
import {
  EMPTY_RUN_NOW_FORM,
  parseUsd,
  runCount,
  runNowBody,
  runNowEstimate,
  runNowEstimateText,
  runNowFormError,
  type RunNowOptions,
} from '../src/lib/run-now';

const OPTIONS: RunNowOptions = {
  blockedReason: null,
  queued: [
    { id: 't1', title: 'Add a CSV export', budgetTag: null, createdAt: '2026-12-01T00:00:00Z' },
    { id: 't2', title: 'Compare queue libraries', budgetTag: 'research', createdAt: '2026-12-01T00:01:00Z' },
  ],
  budgetProfiles: [
    { name: 'default', runUsd: null, runTokens: null },
    { name: 'research', runUsd: 4, runTokens: null },
  ],
  planOnly: { supported: true, agentKind: 'Planner' },
  limits: { maxRuns: 5, maxUsdCap: 500, instructionMax: 4000 },
};

describe('runNowBody', () => {
  it('sends only what was chosen', () => {
    expect(runNowBody(EMPTY_RUN_NOW_FORM)).toEqual({ next: 1 });
    expect(
      runNowBody({
        ...EMPTY_RUN_NOW_FORM,
        mode: 'pick',
        picked: ['t2', 't1'],
        instruction: '  Keep it small. ',
        budgetProfile: 'research',
        usdCap: '$2.50',
        planOnly: true,
      }),
    ).toEqual({ intentIds: ['t2', 't1'], instruction: 'Keep it small.', budgetProfile: 'research', usdCap: 2.5, planOnly: true });
  });
});

describe('parseUsd', () => {
  it('reads plain amounts and rejects the rest', () => {
    expect(parseUsd('2')).toBe(2);
    expect(parseUsd(' $0.75 ')).toBe(0.75);
    expect(parseUsd('')).toBeNull();
    expect(parseUsd('0')).toBeNull();
    expect(parseUsd('-1')).toBeNull();
    expect(parseUsd('1e3')).toBeNull();
    expect(parseUsd('two')).toBeNull();
  });
});

describe('runNowFormError', () => {
  it('passes a valid form and explains what is wrong otherwise', () => {
    expect(runNowFormError(EMPTY_RUN_NOW_FORM, OPTIONS)).toBeNull();
    expect(runNowFormError({ ...EMPTY_RUN_NOW_FORM, mode: 'pick' }, OPTIONS)).toBe('Pick at least one task.');
    expect(runNowFormError({ ...EMPTY_RUN_NOW_FORM, next: 6 }, OPTIONS)).toBe('Choose 1 to 5 tasks.');
    expect(runNowFormError({ ...EMPTY_RUN_NOW_FORM, usdCap: 'abc' }, OPTIONS)).toMatch(/positive amount/);
    expect(runNowFormError({ ...EMPTY_RUN_NOW_FORM, usdCap: '900' }, OPTIONS)).toMatch(/at most \$500/);
    expect(
      runNowFormError({ ...EMPTY_RUN_NOW_FORM, planOnly: true }, { ...OPTIONS, planOnly: { supported: false, agentKind: null } }),
    ).toMatch(/no Planner or PM/);
  });

  it('a pause blocks it with the reason', () => {
    expect(runNowFormError(EMPTY_RUN_NOW_FORM, { ...OPTIONS, blockedReason: 'runs paused for this project' })).toBe(
      'runs paused for this project',
    );
  });

  it('with nothing queued, an instruction is required (it becomes the task)', () => {
    const empty = { ...OPTIONS, queued: [] };
    expect(runNowFormError(EMPTY_RUN_NOW_FORM, empty)).toMatch(/Nothing is queued/);
    expect(runNowFormError({ ...EMPTY_RUN_NOW_FORM, instruction: 'Bump Node' }, empty)).toBeNull();
    expect(runCount({ ...EMPTY_RUN_NOW_FORM, instruction: 'Bump Node' }, 0)).toBe(1);
  });
});

describe('runNowEstimate', () => {
  it('uses the lower of the hard cap and the profile run cap, times the runs', () => {
    const e = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, next: 2, usdCap: '1.5', budgetProfile: 'research' }, OPTIONS);
    expect(e).toEqual({ runs: 2, perRunUsd: 1.5, totalUsd: 3, source: 'cap' });
    expect(runNowEstimateText(e, false)).toBe(
      '2 runs, one after another · each stops at $1.50 (your cap), $3.00 at most in total.',
    );

    const profile = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, usdCap: '10', budgetProfile: 'research' }, OPTIONS);
    expect(profile).toEqual({ runs: 1, perRunUsd: 4, totalUsd: 4, source: 'profile' });
    expect(runNowEstimateText(profile, true)).toBe('1 run (plan only) · stops at $4.00 (the budget profile).');
  });

  it('says when nothing bounds the spend', () => {
    const none: RunNowOptions = { ...OPTIONS, budgetProfiles: [] };
    const e = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, next: 5 }, none);
    // Only two tasks are queued.
    expect(e).toEqual({ runs: 2, perRunUsd: null, totalUsd: null, source: null });
    expect(runNowEstimateText(e, false)).toMatch(/no run cap: each agent's own budget applies/);
  });

  it("uses the default profile's run cap for untagged tasks and names it", () => {
    const withDefault: RunNowOptions = {
      ...OPTIONS,
      budgetProfiles: [
        { name: 'default', runUsd: 10, runTokens: null },
        { name: 'research', runUsd: 4, runTokens: null },
      ],
    };
    const e = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, mode: 'pick', picked: ['t1'] }, withDefault);
    expect(e).toEqual({ runs: 1, perRunUsd: 10, totalUsd: 10, source: 'default-profile' });
    expect(runNowEstimateText(e, false)).toBe("1 run · stops at $10.00 (the lifecycle's default budget profile).");

    // An instruction with nothing queued becomes one untagged task.
    const instr = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, instruction: 'Fix the footer' }, { ...withDefault, queued: [] });
    expect(instr).toMatchObject({ runs: 1, perRunUsd: 10, source: 'default-profile' });

    // A task's [tag] picks its own profile; the two runs' caps differ.
    const both = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, next: 2 }, withDefault);
    expect(both).toEqual({ runs: 2, perRunUsd: 10, totalUsd: 14, source: 'profiles', varies: true });
    expect(runNowEstimateText(both, false)).toBe(
      "2 runs, one after another · each stops at its run cap (up to $10.00) (each task's budget profile), $14.00 at most in total.",
    );
    // A $5 hard cap lowers the default run but not the $4 research run.
    const mixed = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, next: 2, usdCap: '5' }, withDefault);
    expect(mixed).toEqual({ runs: 2, perRunUsd: 5, totalUsd: 9, source: 'mixed', varies: true });

    // A lower hard cap wins over the default profile.
    const capped = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, mode: 'pick', picked: ['t1'], usdCap: '2' }, withDefault);
    expect(capped).toEqual({ runs: 1, perRunUsd: 2, totalUsd: 2, source: 'cap' });
  });

  it("names a task's own [tag] profile, and says when only some runs are capped", () => {
    const tagged = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, mode: 'pick', picked: ['t2'] }, OPTIONS);
    expect(tagged).toEqual({ runs: 1, perRunUsd: 4, totalUsd: 4, source: 'task-tag' });
    expect(runNowEstimateText(tagged, false)).toBe("1 run · stops at $4.00 (the task's budget profile).");

    // OPTIONS' default profile has no run cap: the untagged task is unbounded.
    const some = runNowEstimate({ ...EMPTY_RUN_NOW_FORM, next: 2 }, OPTIONS);
    expect(some).toEqual({ runs: 2, perRunUsd: 4, totalUsd: null, source: 'task-tag', partial: true });
    expect(runNowEstimateText(some, false)).toMatch(/some runs stop at up to \$4\.00 .* the others have no run cap/);
  });
});
