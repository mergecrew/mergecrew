/**
 * Stale-while-revalidate cache for slow external reads, such as live PR
 * state from GitHub, that a page shouldn't wait on.
 *
 * `get` answers from the cache right away. Keys with no value, or one
 * older than `freshMs`, are refreshed in the background by the caller's
 * `fetch`, one fetch per key at a time. Only when a key has no usable
 * value yet does `get` wait for the refresh, and then at most `waitMs`.
 * A fetch that outlives the wait still fills the cache for the next
 * call. After a failed fetch, a group isn't fetched again for
 * `failureBackoffMs`, so an unreachable service doesn't cost every call
 * the wait.
 *
 * Module-level instances outlive the request-scoped services that use
 * them. Keys must carry the tenant (e.g. `org:project:pr`).
 */
export interface SwrCacheOptions {
  /** A value younger than this is served without a refresh. */
  freshMs: number;
  /** A value older than this counts as missing. */
  staleMs: number;
  /** Most entries kept; the oldest are dropped first. */
  max: number;
  /** How long a group isn't fetched again after a failed fetch. */
  failureBackoffMs: number;
  onError?: (err: unknown) => void;
  now?: () => number;
}

interface Entry<V> {
  /** `undefined`: the fetch ran and the source had no value for the key. */
  value: V | undefined;
  at: number;
}

export class SwrCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly failedAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: SwrCacheOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Values for `keys`. `group` scopes the failure backoff (one project's
   * repo, say). `fetch` gets the keys to refresh and returns the values
   * it found; a key it leaves out is remembered as having no value.
   */
  async get(
    group: string,
    keys: string[],
    fetch: (keys: string[]) => Promise<Map<string, V>>,
    waitMs: number,
  ): Promise<Map<string, V>> {
    const now = this.now();
    const missing: string[] = [];
    const due: string[] = [];
    for (const k of new Set(keys)) {
      const e = this.entries.get(k);
      const age = e ? now - e.at : Infinity;
      if (age >= this.opts.staleMs) missing.push(k);
      if (age >= this.opts.freshMs && !this.inflight.has(k)) due.push(k);
    }

    const failed = this.failedAt.get(group);
    const backingOff = failed !== undefined && now - failed < this.opts.failureBackoffMs;
    if (due.length > 0 && !backingOff) this.refresh(group, due, fetch);

    const waits = missing.map((k) => this.inflight.get(k)).filter((p): p is Promise<void> => !!p);
    if (waits.length > 0 && waitMs > 0) await settledWithin(waits, waitMs);

    const out = new Map<string, V>();
    for (const k of keys) {
      const e = this.entries.get(k);
      if (e && e.value !== undefined && this.now() - e.at < this.opts.staleMs) out.set(k, e.value);
    }
    return out;
  }

  /** Test hook: forget everything. */
  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.failedAt.clear();
  }

  private refresh(
    group: string,
    keys: string[],
    fetch: (keys: string[]) => Promise<Map<string, V>>,
  ): void {
    const run: Promise<void> = Promise.resolve()
      // `.then` so a `fetch` that throws synchronously is still caught.
      .then(() => fetch(keys))
      .then(
        (found) => {
          const at = this.now();
          for (const k of keys) this.set(k, { value: found.get(k), at });
          this.failedAt.delete(group);
        },
        (err: unknown) => {
          this.failedAt.set(group, this.now());
          this.opts.onError?.(err);
        },
      )
      .finally(() => {
        for (const k of keys) if (this.inflight.get(k) === run) this.inflight.delete(k);
      });
    for (const k of keys) this.inflight.set(k, run);
  }

  private set(key: string, entry: Entry<V>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size <= this.opts.max) return;
    // Map iteration is insertion order: the first keys are the oldest.
    for (const k of this.entries.keys()) {
      if (this.entries.size <= this.opts.max) break;
      this.entries.delete(k);
    }
  }
}

/** Resolves when every promise has settled or after `ms`, whichever is first. */
function settledWithin(ps: Promise<unknown>[], ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    void Promise.allSettled(ps).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
