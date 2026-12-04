import type { Redis } from 'ioredis';

/**
 * Fixed-window counter in Redis, shared by every API instance (the
 * throttler's own store is per process and per IP). Returns whether this
 * hit is within `limit` for the current window and, when it isn't, how
 * long until the window resets.
 */
export async function hitFixedWindow(
  redis: Pick<Redis, 'multi'>,
  key: string,
  limit: number,
  windowSec: number,
  now: number = Date.now(),
): Promise<{ allowed: boolean; retryAfterMs: number }> {
  const windowMs = windowSec * 1000;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const bucket = `ratelimit:${key}:${windowStart}`;
  const res = await redis
    .multi()
    .incr(bucket)
    .pexpire(bucket, windowMs + 1000)
    .exec();
  const count = Number(res?.[0]?.[1] ?? 0);
  return { allowed: count <= limit, retryAfterMs: windowStart + windowMs - now };
}
