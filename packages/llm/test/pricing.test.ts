import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_PRICES, PRICES_LAST_VERIFIED } from '@mergecrew/db';
import {
  PRICE_CACHE_TTL_MS,
  clearPriceCache,
  estimateUsd,
  fallbackPrice,
  priceCandidates,
  priceFor,
} from '../src/pricing.js';

/** Rows the fake price table returns, keyed `${providerKind}/${modelId}`. */
const { table, findMany } = vi.hoisted(() => {
  const table = new Map<string, any[]>();
  const findMany = vi.fn(
    async ({ where }: any) => table.get(`${where.providerKind}/${where.modelId}`) ?? [],
  );
  return { table, findMany };
});

vi.mock('@mergecrew/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/db')>();
  return {
    ...actual,
    withTenant: async (_org: string, fn: (tx: any) => unknown) =>
      fn({ modelPriceTable: { findMany } }),
  };
});

const NOW = new Date('2026-12-04T12:00:00Z');

function row(
  effectiveAt: string,
  input: number,
  output: number,
  extra: Record<string, unknown> = {},
) {
  return {
    effectiveAt: new Date(effectiveAt),
    inputPerMillionUsd: String(input),
    outputPerMillionUsd: String(output),
    cacheReadPerMillionUsd: null,
    cacheWritePerMillionUsd: null,
    longContextThresholdTokens: null,
    ...extra,
  };
}

beforeEach(() => {
  table.clear();
  findMany.mockClear();
  clearPriceCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('priceCandidates', () => {
  it('maps dated IDs to their alias', () => {
    expect(priceCandidates('anthropic', 'claude-haiku-4-5-20251001').map((c) => c.modelId)).toEqual(
      ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'],
    );
    expect(priceCandidates('openai', 'gpt-4o-2024-08-06').map((c) => c.modelId)).toContain(
      'gpt-4o',
    );
  });

  it('maps Bedrock geo and bare IDs to the global profile with the regional premium', () => {
    expect(priceCandidates('bedrock', 'us.anthropic.claude-opus-5-5')).toEqual([
      { modelId: 'us.anthropic.claude-opus-5-5', multiplier: 1 },
      { modelId: 'global.anthropic.claude-opus-5-5', multiplier: 1.1 },
    ]);
    expect(priceCandidates('bedrock', 'anthropic.claude-haiku-4-5-20251001-v1:0').at(-1)).toEqual({
      modelId: 'global.anthropic.claude-haiku-4-5',
      multiplier: 1.1,
    });
    expect(priceCandidates('bedrock', 'global.anthropic.claude-opus-5-5')).toEqual([
      { modelId: 'global.anthropic.claude-opus-5-5', multiplier: 1 },
    ]);
  });
});

describe('priceFor', () => {
  it('prices the alias and the dated ID the same', async () => {
    const alias = await priceFor('org', 'anthropic', 'claude-haiku-4-5', NOW);
    const dated = await priceFor('org', 'anthropic', 'claude-haiku-4-5-20251001', NOW);
    expect(alias.source).toBe('catalog');
    expect(dated.price).toEqual(alias.price);
    expect(dated.price.inputPerMillionUsd).toBe(1);
  });

  it('prefers a table row in effect at the turn time over the built-in list', async () => {
    table.set('anthropic/claude-opus-5-5', [
      row('2026-12-01T00:00:00Z', 3, 15),
      row('2026-01-01T00:00:00Z', 9, 45),
    ]);
    const now = await priceFor('org', 'anthropic', 'claude-opus-5-5', NOW);
    expect(now).toMatchObject({
      source: 'table',
      price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
    });
    clearPriceCache();
    const earlier = await priceFor(
      'org',
      'anthropic',
      'claude-opus-5-5',
      new Date('2026-06-01T00:00:00Z'),
    );
    expect(earlier.price.inputPerMillionUsd).toBe(9);
  });

  it('applies the Bedrock regional premium to a geo profile', async () => {
    const r = await priceFor('org', 'bedrock', 'us.anthropic.claude-opus-5-5', NOW);
    expect(r.source).toBe('catalog');
    expect(r.price.inputPerMillionUsd).toBeCloseTo(4.4, 10);
    expect(r.price.outputPerMillionUsd).toBeCloseTo(22, 10);
  });

  it('prices GPT-6.3 Astra from the built-in list, long-context tier included', async () => {
    const r = await priceFor('org', 'openai', 'gpt-6.3-astra', new Date('2026-12-16T00:00:00Z'));
    expect(r).toMatchObject({
      source: 'catalog',
      price: {
        inputPerMillionUsd: 8,
        outputPerMillionUsd: 40,
        longContext: { thresholdTokens: 272_000, inputPerMillionUsd: 16 },
      },
    });
  });

  it('never prices an unknown model at zero', async () => {
    const r = await priceFor('org', 'anthropic', 'claude-unknown-9', NOW);
    expect(r.source).toBe('fallback');
    expect(r.price.inputPerMillionUsd).toBeGreaterThan(0);
    const usd = estimateUsd(r.price, { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 });
    expect(usd).toBeGreaterThan(0);
  });

  it('charges an unknown model at least as much as any listed model of its provider', async () => {
    for (const kind of ['anthropic', 'openai', 'bedrock'] as const) {
      const fb = fallbackPrice(kind);
      for (const p of MODEL_PRICES.filter((m) => m.providerKind === kind)) {
        expect(fb.inputPerMillionUsd).toBeGreaterThanOrEqual(p.input);
        expect(fb.outputPerMillionUsd).toBeGreaterThanOrEqual(p.output);
        expect(fb.cacheReadPerMillionUsd!).toBeGreaterThanOrEqual(p.cacheRead ?? 0);
      }
    }
  });

  it('treats self-hosted Ollama models as free, not unpriced', async () => {
    const r = await priceFor('org', 'ollama', 'llama3.2:3b', NOW);
    expect(r.source).toBe('free');
  });

  it('caches lookups, misses included, and re-reads the table after the TTL', async () => {
    vi.useFakeTimers({ now: NOW });
    const first = await priceFor('org', 'openai', 'gpt-new', NOW);
    expect(first.source).toBe('fallback');
    const calls = findMany.mock.calls.length;

    table.set('openai/gpt-new', [row('2026-12-01T00:00:00Z', 1, 2)]);
    expect((await priceFor('org', 'openai', 'gpt-new', NOW)).source).toBe('fallback');
    expect(findMany.mock.calls.length).toBe(calls);

    vi.advanceTimersByTime(PRICE_CACHE_TTL_MS + 1);
    const later = await priceFor('org', 'openai', 'gpt-new', NOW);
    expect(later).toMatchObject({
      source: 'table',
      price: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
    });
  });
});

describe('estimateUsd long-context tier', () => {
  it('uses the long-context rates when the whole prompt is over the threshold', async () => {
    const { price } = await priceFor('org', 'anthropic', 'claude-haiku-5-5', NOW);
    const short = estimateUsd(price, {
      inputTokens: 100_000,
      outputTokens: 1_000_000,
      totalTokens: 0,
    });
    expect(short).toBeCloseTo(0.01 + 0.5, 10);
    // 60K uncached + 50K cache read = 110K prompt: every bucket at the long rate.
    const long = estimateUsd(price, {
      inputTokens: 60_000,
      cacheReadTokens: 50_000,
      outputTokens: 1_000_000,
      totalTokens: 0,
    });
    expect(long).toBeCloseTo(0.06 * 0.5 + 0.05 * 0.05 + 2.5, 10);
  });
});

describe('built-in price list', () => {
  it('lists every Claude row with cache read and write prices, writes at 1.25x input', () => {
    for (const p of MODEL_PRICES.filter((m) => m.modelId.includes('claude'))) {
      expect(p.cacheRead, p.modelId).not.toBeNull();
      expect(p.cacheWrite, p.modelId).toBeCloseTo(p.input * 1.25, 6);
    }
  });

  it('has one row per model and effective date', () => {
    const keys = MODEL_PRICES.map((p) => `${p.providerKind}/${p.modelId}@${p.effectiveAt}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // Only a reminder: CI must never fail because of the calendar alone,
  // so an old check date logs a warning instead of failing.
  it('records a valid price check date, and warns when it is over 180 days old', () => {
    const verifiedAt = Date.parse(`${PRICES_LAST_VERIFIED}T00:00:00Z`);
    expect(Number.isNaN(verifiedAt), PRICES_LAST_VERIFIED).toBe(false);
    const ageDays = (Date.now() - verifiedAt) / 86_400_000;
    if (ageDays > 180) {
      console.warn(
        `The built-in price list was last checked ${Math.floor(ageDays)} days ago. ` +
          'Re-check packages/db/src/model-prices.ts against the provider pricing pages and bump PRICES_LAST_VERIFIED.',
      );
    }
  });
});
