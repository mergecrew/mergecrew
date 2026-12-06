import { describe, expect, it } from 'vitest';
import { canRollBack, inReadyToPromote, promotionConfigured } from '../src/lib/digest-actions';

describe('digest actions', () => {
  it('treats a missing or deferred promotion strategy as not configured', () => {
    expect(promotionConfigured(null)).toBe(false);
    expect(promotionConfigured(undefined)).toBe(false);
    expect(promotionConfigured('deferred')).toBe(false);
    expect(promotionConfigured('release-branch')).toBe(true);
  });

  it('offers Promote only for changes listed under Ready to promote', () => {
    expect(inReadyToPromote({ status: 'dev_deployed', prNumber: 4 })).toBe(true);
    expect(inReadyToPromote({ status: 'dev_deployed', prNumber: null })).toBe(false);
    expect(inReadyToPromote({ status: 'dev_deployed', prNumber: 4, lastPromoteRunId: 'r' })).toBe(
      false,
    );
    expect(inReadyToPromote({ status: 'dev_deployed', prNumber: 4, droppedAt: '2026-01-01' })).toBe(
      false,
    );
    expect(inReadyToPromote({ status: 'pr_open', prNumber: 4 })).toBe(false);
    expect(inReadyToPromote({ status: 'promoted', prNumber: 4 })).toBe(false);
  });

  it('offers Roll back only for shipped changes not yet reverted', () => {
    expect(canRollBack({ status: 'promoted', prNumber: 4 })).toBe(true);
    expect(canRollBack({ status: 'promoted', prNumber: 4, revertPrNumber: 5 })).toBe(false);
    expect(canRollBack({ status: 'promoted', prNumber: null })).toBe(false);
    expect(canRollBack({ status: 'dev_deployed', prNumber: 4 })).toBe(false);
    expect(canRollBack({ status: 'rolled_back', prNumber: 4 })).toBe(false);
  });
});
