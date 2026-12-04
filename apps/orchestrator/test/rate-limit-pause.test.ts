/**
 * Rate-limit pauses: the wake job fires at the jittered `wakeAt` stored on
 * the pause, and a step stops pausing after
 * MAX_CONSECUTIVE_RATE_LIMIT_PAUSES rate limits in a row (#1076).
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_CONSECUTIVE_RATE_LIMIT_PAUSES,
  RATE_LIMIT_RETRIES_EXHAUSTED,
  RATE_LIMIT_WAKE_JITTER_MS,
  consecutiveRateLimitPauses,
  rateLimitRetriesExhaustedReason,
  rateLimitWake,
} from '../src/rate-limit-pause.js';

describe('rateLimitWake', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');

  it('uses the same jittered instant for wakeAt and the job delay', () => {
    const { wakeAt, delayMs } = rateLimitWake(60_000, now, () => 0.5);
    expect(delayMs).toBe(60_000 + RATE_LIMIT_WAKE_JITTER_MS / 2);
    expect(wakeAt.getTime()).toBe(now + delayMs);
  });

  it('keeps the jitter below the cap and never waits less than retry-after', () => {
    expect(rateLimitWake(1_000, now, () => 0).delayMs).toBe(1_000);
    expect(rateLimitWake(1_000, now, () => 0.999_999).delayMs).toBeLessThan(
      1_000 + RATE_LIMIT_WAKE_JITTER_MS,
    );
    expect(rateLimitWake(-5, now, () => 0).delayMs).toBe(0);
  });
});

describe('consecutiveRateLimitPauses', () => {
  function fakeTx(lastCallAt: Date | null, pauses: Date[]) {
    const seen: any[] = [];
    const tx = {
      llmInvocation: {
        findFirst: async () => (lastCallAt ? { occurredAt: lastCallAt } : null),
      },
      runPause: {
        count: async ({ where }: any) => {
          seen.push(where);
          const after: Date | undefined = where.pausedAt?.gt;
          return pauses.filter((p) => !after || p > after).length;
        },
      },
    };
    return { tx: tx as any, seen };
  }

  it('counts every rate-limit pause of a step that never got a model call through', async () => {
    const { tx, seen } = fakeTx(null, [new Date(1), new Date(2), new Date(3)]);
    expect(await consecutiveRateLimitPauses(tx, 'step-1')).toBe(3);
    expect(seen[0]).toEqual({ stepId: 'step-1', kind: 'rate_limit' });
  });

  it('only counts pauses since the last model call that went through', async () => {
    const { tx } = fakeTx(new Date(10), [new Date(1), new Date(2), new Date(11), new Date(12)]);
    expect(await consecutiveRateLimitPauses(tx, 'step-1')).toBe(2);
  });
});

describe('rate-limit cap', () => {
  it('is a bounded number of pauses', () => {
    expect(MAX_CONSECUTIVE_RATE_LIMIT_PAUSES).toBeGreaterThan(1);
    expect(MAX_CONSECUTIVE_RATE_LIMIT_PAUSES).toBeLessThanOrEqual(20);
  });

  it('fails with a recognizable reason', () => {
    expect(rateLimitRetriesExhaustedReason(10)).toMatch(
      new RegExp(`^${RATE_LIMIT_RETRIES_EXHAUSTED}: .*10 pauses in a row`),
    );
  });
});
