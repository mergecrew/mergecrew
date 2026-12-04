/**
 * Rate-limit pauses: when a paused step wakes up, and when to stop
 * waiting.
 *
 * A step the provider rate-limits (or reports overloaded) pauses its run
 * and is dispatched again after the provider's `retry-after` (or a
 * default wait) plus up to 30 s of jitter, so runs paused by the same
 * limit don't all retry at once. The wake job and `run_pauses.wake_at`
 * use the same instant.
 *
 * A step that keeps getting rate-limited without a single model call
 * going through fails after `MAX_CONSECUTIVE_RATE_LIMIT_PAUSES` pauses in
 * a row instead of retrying forever.
 */
import type { Tx } from '@mergecrew/db';

/** Upper bound of the random delay added to every rate-limit wake. */
export const RATE_LIMIT_WAKE_JITTER_MS = 30_000;

/**
 * Pauses in a row, with no model call succeeding in between, after which
 * the step fails with `rate_limit_retries_exhausted`. With the default
 * 60 s wait that is at least 10 minutes of retrying.
 */
export const MAX_CONSECUTIVE_RATE_LIMIT_PAUSES = 10;

/** Reason prefix for a step that failed because the rate limit never cleared. */
export const RATE_LIMIT_RETRIES_EXHAUSTED = 'rate_limit_retries_exhausted';

/** When a rate-limited step wakes, and the matching job delay. */
export function rateLimitWake(
  retryAfterMs: number,
  now: number = Date.now(),
  random: () => number = Math.random,
): { wakeAt: Date; delayMs: number } {
  const delayMs = Math.max(0, retryAfterMs) + Math.floor(random() * RATE_LIMIT_WAKE_JITTER_MS);
  return { wakeAt: new Date(now + delayMs), delayMs };
}

/**
 * Rate-limit pauses this step has had since its last model call that
 * went through (all of them when it has made none).
 */
export async function consecutiveRateLimitPauses(
  tx: Pick<Tx, 'runPause' | 'llmInvocation'>,
  stepId: string,
): Promise<number> {
  const lastCall = await tx.llmInvocation.findFirst({
    where: { agentStepId: stepId },
    orderBy: { occurredAt: 'desc' },
    select: { occurredAt: true },
  });
  return tx.runPause.count({
    where: {
      stepId,
      kind: 'rate_limit',
      ...(lastCall ? { pausedAt: { gt: lastCall.occurredAt } } : {}),
    },
  });
}

/** The step failure reason once the cap is hit. */
export function rateLimitRetriesExhaustedReason(pauses: number): string {
  return (
    `${RATE_LIMIT_RETRIES_EXHAUSTED}: the provider kept rate-limiting this step ` +
    `(${pauses} pauses in a row with no model call going through); ` +
    'raise your provider tier, put a model from another provider first in the LLM profile, or run it again later'
  );
}
