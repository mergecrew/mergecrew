import { describe, expect, it } from 'vitest';
import {
  effectiveRunCap,
  isPlanningKind,
  runBatchOf,
  runCapSource,
  runDryRunOf,
  runOptionsOf,
} from '../src/run-options.js';

describe('runOptionsOf', () => {
  it('reads the options a run was started with', () => {
    expect(
      runOptionsOf({
        manual: true,
        runOptions: { instruction: 'Keep it small', budgetProfile: 'research', usdCap: 1.5, planOnly: true },
      }),
    ).toEqual({ instruction: 'Keep it small', budgetProfile: 'research', usdCap: 1.5, planOnly: true });
  });

  it('drops missing or malformed fields', () => {
    expect(runOptionsOf(null)).toEqual({});
    expect(runOptionsOf({ manual: true })).toEqual({});
    expect(runOptionsOf({ runOptions: { instruction: '  ', usdCap: -1, planOnly: 'yes', budgetProfile: 3 } })).toEqual({});
    expect(runOptionsOf({ runOptions: { usdCap: Number.NaN } })).toEqual({});
  });
});

describe('runBatchOf', () => {
  it('reads a valid batch and rejects a malformed one', () => {
    expect(runBatchOf({ batch: { id: 'b1', index: 2, total: 3 } })).toEqual({ id: 'b1', index: 2, total: 3 });
    expect(runBatchOf({ batch: { id: 'b1', index: 4, total: 3 } })).toBeNull();
    expect(runBatchOf({ batch: { index: 1, total: 1 } })).toBeNull();
    expect(runBatchOf({})).toBeNull();
  });
});

describe('effectiveRunCap', () => {
  it('takes the lower USD figure and keeps the profile token cap', () => {
    expect(effectiveRunCap({ usd: 4, tokens: 1000 }, 2)).toEqual({ usd: 2, tokens: 1000 });
    expect(effectiveRunCap({ usd: 1 }, 2)).toEqual({ usd: 1 });
    expect(effectiveRunCap(undefined, 3)).toEqual({ usd: 3 });
    expect(effectiveRunCap({ tokens: 500 }, undefined)).toEqual({ tokens: 500 });
    expect(effectiveRunCap(undefined, undefined)).toBeUndefined();
  });

  it('names what set the cap', () => {
    expect(runCapSource({ usdCap: 2 })).toBe('run cap $2.00');
    expect(runCapSource({ profileName: 'research', profileRun: { usd: 4 } })).toBe('budget profile "research"');
    expect(runCapSource({ profileName: 'default' })).toBe('');
  });
});

describe('isPlanningKind', () => {
  it('is true for Planner and PM only', () => {
    expect(isPlanningKind('Planner')).toBe(true);
    expect(isPlanningKind('PM')).toBe(true);
    expect(isPlanningKind('Coder')).toBe(false);
    expect(isPlanningKind(undefined)).toBe(false);
  });
});

describe('runDryRunOf', () => {
  it('reads the dry-run setting recorded when the run started', () => {
    expect(runDryRunOf({ manual: true, dryRun: true })).toBe(true);
    expect(runDryRunOf({ dryRun: false })).toBe(false);
  });

  it('is null when the run has none recorded, so callers use the project setting', () => {
    expect(runDryRunOf(null)).toBeNull();
    expect(runDryRunOf({ manual: true })).toBeNull();
    expect(runDryRunOf({ dryRun: 'yes' })).toBeNull();
  });
});
