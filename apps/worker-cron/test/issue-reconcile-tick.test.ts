import { describe, expect, it } from 'vitest';
import { isNewSlot, issueReconcileIntervalMs } from '../src/issue-reconcile-tick.js';

describe('issue reconcile cadence', () => {
  it('defaults to every 15 minutes and ignores bad values', () => {
    expect(issueReconcileIntervalMs({})).toBe(15 * 60_000);
    expect(issueReconcileIntervalMs({ WORKER_CRON_ISSUE_RECONCILE_MIN: '5' })).toBe(5 * 60_000);
    expect(issueReconcileIntervalMs({ WORKER_CRON_ISSUE_RECONCILE_MIN: '0' })).toBe(15 * 60_000);
    expect(issueReconcileIntervalMs({ WORKER_CRON_ISSUE_RECONCILE_MIN: 'x' })).toBe(15 * 60_000);
  });

  it('runs once per interval slot', () => {
    const interval = 15 * 60_000;
    const t0 = new Date(Date.UTC(2026, 0, 1, 10, 0, 30));
    const slot = Math.floor(t0.getTime() / interval);
    expect(isNewSlot(null, t0, interval)).toBe(true);
    expect(isNewSlot(slot, new Date(t0.getTime() + 60_000), interval)).toBe(false);
    expect(isNewSlot(slot, new Date(t0.getTime() + interval), interval)).toBe(true);
  });
});
