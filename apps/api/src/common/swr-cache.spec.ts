import { SwrCache } from './swr-cache';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setImmediate(r));

function cache(now: { t: number }, onError?: (e: unknown) => void) {
  return new SwrCache<string>({
    freshMs: 60_000,
    staleMs: 3_600_000,
    max: 3,
    failureBackoffMs: 30_000,
    now: () => now.t,
    onError,
  });
}

describe('SwrCache', () => {
  it('waits for a cold key, then serves it from cache without fetching', async () => {
    const now = { t: 0 };
    const c = cache(now);
    const fetch = jest.fn(async (keys: string[]) => new Map(keys.map((k) => [k, `v:${k}`])));
    expect(await c.get('g', ['a', 'b'], fetch, 1_000)).toEqual(
      new Map([
        ['a', 'v:a'],
        ['b', 'v:b'],
      ]),
    );
    expect(await c.get('g', ['a'], fetch, 1_000)).toEqual(new Map([['a', 'v:a']]));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('caps the cold wait and lets the late fetch fill the cache', async () => {
    const c = cache({ t: 0 });
    const d = deferred<Map<string, string>>();
    const fetch = jest.fn(() => d.promise);
    const started = Date.now();
    expect((await c.get('g', ['a'], fetch, 20)).size).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
    d.resolve(new Map([['a', 'late']]));
    await flush();
    expect(await c.get('g', ['a'], fetch, 20)).toEqual(new Map([['a', 'late']]));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('serves a stale value at once and refreshes it in the background', async () => {
    const now = { t: 0 };
    const c = cache(now);
    await c.get('g', ['a'], async () => new Map([['a', 'old']]), 1_000);
    now.t = 120_000; // past fresh, within stale
    const d = deferred<Map<string, string>>();
    const fetch = jest.fn(() => d.promise);
    expect(await c.get('g', ['a'], fetch, 5_000)).toEqual(new Map([['a', 'old']]));
    expect(fetch).toHaveBeenCalledWith(['a']);
    // A second call while the refresh runs doesn't start another.
    await c.get('g', ['a'], fetch, 5_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    d.resolve(new Map([['a', 'new']]));
    await flush();
    expect(await c.get('g', ['a'], fetch, 0)).toEqual(new Map([['a', 'new']]));
  });

  it('only fetches the keys that are missing or stale', async () => {
    const now = { t: 0 };
    const c = cache(now);
    await c.get('g', ['a'], async () => new Map([['a', '1']]), 1_000);
    const fetch = jest.fn(async (keys: string[]) => new Map(keys.map((k) => [k, k])));
    await c.get('g', ['a', 'b'], fetch, 1_000);
    expect(fetch).toHaveBeenCalledWith(['b']);
  });

  it('remembers keys the source has no value for until they go stale', async () => {
    const c = cache({ t: 0 });
    const fetch = jest.fn(async () => new Map<string, string>());
    expect((await c.get('g', ['gone'], fetch, 1_000)).size).toBe(0);
    await c.get('g', ['gone'], fetch, 1_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('after a failure keeps the old value and backs off the group', async () => {
    const now = { t: 0 };
    const onError = jest.fn();
    const c = cache(now, onError);
    await c.get('g', ['a'], async () => new Map([['a', 'old']]), 1_000);
    now.t = 120_000;
    const failing = jest.fn(async () => {
      throw new Error('boom');
    });
    expect(await c.get('g', ['a'], failing, 1_000)).toEqual(new Map([['a', 'old']]));
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    // Within the backoff: no new fetch, no wait for a cold key either.
    now.t = 130_000;
    const started = Date.now();
    expect((await c.get('g', ['a', 'cold'], failing, 5_000)).get('a')).toBe('old');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(failing).toHaveBeenCalledTimes(1);
    // After it, the group is tried again.
    now.t = 200_000;
    await c.get('g', ['a'], failing, 1_000);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('does not serve values past staleMs', async () => {
    const now = { t: 0 };
    const c = cache(now);
    await c.get('g', ['a'], async () => new Map([['a', 'old']]), 1_000);
    now.t = 4_000_000;
    const d = deferred<Map<string, string>>();
    expect((await c.get('g', ['a'], () => d.promise, 10)).size).toBe(0);
  });

  it('a synchronous throw in fetch is handled like a rejection', async () => {
    const onError = jest.fn();
    const c = cache({ t: 0 }, onError);
    const fetch = (() => {
      throw new Error('sync');
    }) as unknown as (keys: string[]) => Promise<Map<string, string>>;
    expect((await c.get('g', ['a'], fetch, 1_000)).size).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('drops the oldest entries past max', async () => {
    const c = cache({ t: 0 });
    const fetch = jest.fn(async (keys: string[]) => new Map(keys.map((k) => [k, k])));
    await c.get('g', ['a', 'b', 'c', 'd'], fetch, 1_000);
    fetch.mockClear();
    await c.get('g', ['a'], fetch, 1_000);
    expect(fetch).toHaveBeenCalledWith(['a']);
  });
});
