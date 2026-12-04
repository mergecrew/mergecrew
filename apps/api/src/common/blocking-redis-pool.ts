import type { Redis } from 'ioredis';

/**
 * Dedicated connections for blocking Redis commands (BRPOP and friends).
 *
 * A blocking command monopolizes the connection it runs on: every other
 * command queued on that socket waits until it returns. The API's shared
 * BullMQ connection must therefore never run one, or a handful of idle
 * long-polls would delay every `queue.add`, the health check and the
 * result LPUSH a waiting dispatch depends on.
 *
 * Each blocking call borrows its own connection (a `duplicate()` of the
 * shared one, so it inherits URL, auth and TLS settings). Idle
 * connections are kept for reuse up to `maxIdle`. Two limits bound the
 * total: `maxTotal` across the process and `maxPerScope` per caller
 * scope (the org for runner-agent long-polls), so one tenant can't take
 * every connection.
 */
export class BlockingRedisPoolExhaustedError extends Error {
  constructor(
    readonly reason: 'scope' | 'total',
    readonly scope: string,
  ) {
    super(
      reason === 'scope'
        ? `too many concurrent long-polls for ${scope}`
        : 'too many concurrent long-polls on this API instance',
    );
    this.name = 'BlockingRedisPoolExhaustedError';
  }
}

export interface BlockingRedisPoolOptions {
  /** Creates a fresh connection. Usually `() => shared.duplicate()`. */
  create: () => Redis;
  maxTotal?: number;
  maxPerScope?: number;
  maxIdle?: number;
}

export class BlockingRedisPool {
  private readonly create: () => Redis;
  private readonly maxTotal: number;
  private readonly maxPerScope: number;
  private readonly maxIdle: number;
  private readonly idle: Redis[] = [];
  private readonly perScope = new Map<string, number>();
  private inUse = 0;
  private closed = false;

  constructor(opts: BlockingRedisPoolOptions) {
    this.create = opts.create;
    this.maxTotal = opts.maxTotal ?? 256;
    this.maxPerScope = opts.maxPerScope ?? 16;
    this.maxIdle = opts.maxIdle ?? 16;
  }

  /** Number of connections currently lent out. */
  get active(): number {
    return this.inUse;
  }

  /** Lent-out connections for one scope. */
  activeFor(scope: string): number {
    return this.perScope.get(scope) ?? 0;
  }

  /**
   * Runs `fn` with a connection nobody else uses for the duration.
   * Throws `BlockingRedisPoolExhaustedError` instead of queueing when a
   * limit is reached, so callers can answer 429 and the client backs off.
   */
  async run<T>(scope: string, fn: (conn: Redis) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('BlockingRedisPool is closed');
    const scoped = this.perScope.get(scope) ?? 0;
    if (scoped >= this.maxPerScope) {
      throw new BlockingRedisPoolExhaustedError('scope', scope);
    }
    if (this.inUse >= this.maxTotal) {
      throw new BlockingRedisPoolExhaustedError('total', scope);
    }
    this.inUse++;
    this.perScope.set(scope, scoped + 1);
    const conn = this.idle.pop() ?? this.create();
    let healthy = true;
    try {
      return await fn(conn);
    } catch (err) {
      // A failed command may leave the socket mid-reply; don't reuse it.
      healthy = false;
      throw err;
    } finally {
      this.inUse--;
      const left = (this.perScope.get(scope) ?? 1) - 1;
      if (left <= 0) this.perScope.delete(scope);
      else this.perScope.set(scope, left);
      if (healthy && !this.closed && this.idle.length < this.maxIdle && conn.status === 'ready') {
        this.idle.push(conn);
      } else {
        conn.disconnect();
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const conns = this.idle.splice(0);
    await Promise.all(conns.map((c) => c.quit().catch(() => c.disconnect())));
  }
}
