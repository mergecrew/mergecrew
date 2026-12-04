import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MONTHLY_SPEND_LIMIT_USD,
  effectiveMonthlySpendLimit,
  orgSpendLimitStatus,
  spendLimitReachedMessage,
  spendLimitStatus,
  spendLimitStopReason,
} from '../src/org-spend-limit.js';

describe('effectiveMonthlySpendLimit', () => {
  it('an org that set nothing gets the $100 default, not unlimited', () => {
    expect(DEFAULT_MONTHLY_SPEND_LIMIT_USD).toBe(100);
    expect(effectiveMonthlySpendLimit({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null })).toEqual({
      limitUsd: 100,
      source: 'default',
    });
    expect(effectiveMonthlySpendLimit(null)).toEqual({ limitUsd: 100, source: 'default' });
  });

  it('a custom limit (Prisma Decimal or string) wins over the default, including 0', () => {
    expect(effectiveMonthlySpendLimit({ monthlySpendCapUsd: '250.00', monthlySpendCapDisabledAt: null })).toEqual({
      limitUsd: 250,
      source: 'custom',
    });
    expect(effectiveMonthlySpendLimit({ monthlySpendCapUsd: 0, monthlySpendCapDisabledAt: null })).toEqual({
      limitUsd: 0,
      source: 'custom',
    });
  });

  it('only a deliberate off means unlimited, whatever the stored limit', () => {
    const off = new Date('2026-12-01T00:00:00Z');
    expect(effectiveMonthlySpendLimit({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: off })).toEqual({
      limitUsd: null,
      source: 'off',
    });
    expect(effectiveMonthlySpendLimit({ monthlySpendCapUsd: 50, monthlySpendCapDisabledAt: off }).limitUsd).toBeNull();
  });
});

describe('spendLimitStatus', () => {
  const now = new Date('2026-12-15T12:00:00Z');
  it('is reached at the limit, not only past it', () => {
    const s = spendLimitStatus({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null }, 100, now);
    expect(s).toMatchObject({ limitUsd: 100, reached: true, remainingUsd: 0 });
    expect(s.periodStart.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(s.periodEnd.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(spendLimitStatus(null, 99.99, now)).toMatchObject({ reached: false });
  });

  it('never reached when off', () => {
    const s = spendLimitStatus({ monthlySpendCapUsd: 10, monthlySpendCapDisabledAt: now }, 1e6, now);
    expect(s).toMatchObject({ limitUsd: null, reached: false, remainingUsd: null, source: 'off' });
  });
});

describe('orgSpendLimitStatus', () => {
  it('sums llm_invocations.usd_estimate from 00:00 UTC on the 1st', async () => {
    const aggregate = vi.fn(async () => ({ _sum: { usdEstimate: '42.5' } }));
    const tx = {
      organization: { findUnique: vi.fn(async () => ({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null })) },
      llmInvocation: { aggregate },
    };
    const s = await orgSpendLimitStatus(tx as any, 'org-1', new Date('2026-12-03T23:59:00Z'));
    expect(aggregate).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', occurredAt: { gte: new Date('2026-12-01T00:00:00Z') } },
      _sum: { usdEstimate: true },
    });
    expect(s).toMatchObject({ limitUsd: 100, monthToDateUsd: 42.5, remainingUsd: 57.5, reached: false });
  });

  it('skips the sum when the limit is off', async () => {
    const aggregate = vi.fn();
    const tx = {
      organization: { findUnique: vi.fn(async () => ({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: new Date() })) },
      llmInvocation: { aggregate },
    };
    const s = await orgSpendLimitStatus(tx as any, 'org-1');
    expect(aggregate).not.toHaveBeenCalled();
    expect(s.reached).toBe(false);
  });
});

describe('messages', () => {
  const status = { limitUsd: 100, monthToDateUsd: 100.4, periodEnd: new Date('2027-01-01T00:00:00Z') };
  it('says what happened, when it resets and how to change it', () => {
    expect(spendLimitReachedMessage(status)).toBe(
      "This organization reached its monthly spend limit ($100.40 spent of $100.00 this month). New runs won't start until the limit resets on Jan 1 (UTC) or an admin raises or turns off the limit in Settings.",
    );
    expect(spendLimitStopReason(status)).toBe(
      'org_spend_limit_reached: monthly spend limit reached, org spent $100.40 of $100.00 this month',
    );
  });
});
