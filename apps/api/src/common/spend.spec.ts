import { spendByRunUsd, startOfUtcMonth, sumSpendUsd } from './spend';

function stubTx(sum: unknown, groups: Array<{ runId: string | null; _sum: { usdEstimate: unknown } }> = []) {
  return {
    llmInvocation: {
      aggregate: jest.fn(async () => ({ _sum: { usdEstimate: sum } })),
      groupBy: jest.fn(async () => groups),
    },
  };
}

describe('sumSpendUsd', () => {
  it('sums llm_invocations for the org, optionally one project and a window', async () => {
    const tx = stubTx('202.599148');
    const since = new Date('2026-12-01T00:00:00Z');
    const until = new Date('2026-12-02T00:00:00Z');
    await expect(sumSpendUsd(tx as any, { organizationId: 'o1', projectId: 'p1', since, until })).resolves.toBe(
      202.599148,
    );
    expect(tx.llmInvocation.aggregate).toHaveBeenCalledWith({
      where: { organizationId: 'o1', projectId: 'p1', occurredAt: { gte: since, lt: until } },
      _sum: { usdEstimate: true },
    });
  });

  it('has no date filter for all-time totals, and reads no rows as $0', async () => {
    const tx = stubTx(null);
    await expect(sumSpendUsd(tx as any, { organizationId: 'o1' })).resolves.toBe(0);
    expect(tx.llmInvocation.aggregate).toHaveBeenCalledWith({
      where: { organizationId: 'o1' },
      _sum: { usdEstimate: true },
    });
  });
});

describe('spendByRunUsd', () => {
  it('groups once for all runs and skips the query when there are none', async () => {
    const tx = stubTx(0, [
      { runId: 'r1', _sum: { usdEstimate: '1.5' } },
      { runId: null, _sum: { usdEstimate: '9' } },
    ]);
    const m = await spendByRunUsd(tx as any, 'o1', ['r1', 'r2']);
    expect(Object.fromEntries(m)).toEqual({ r1: 1.5 });
    expect(tx.llmInvocation.groupBy).toHaveBeenCalledTimes(1);
    const empty = stubTx(0);
    await spendByRunUsd(empty as any, 'o1', []);
    expect(empty.llmInvocation.groupBy).not.toHaveBeenCalled();
  });
});

describe('startOfUtcMonth', () => {
  it('is midnight UTC on the 1st, whatever the local zone', () => {
    expect(startOfUtcMonth(new Date('2026-12-31T23:30:00-08:00')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(startOfUtcMonth(new Date('2026-12-02T10:00:00Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });
});
