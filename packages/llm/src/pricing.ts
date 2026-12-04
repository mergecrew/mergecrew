import { BEDROCK_REGIONAL_PREMIUM, MODEL_PRICES, withTenant, type ModelPrice } from '@mergecrew/db';
import type { Usage } from './types.js';

export interface LongContextPriceRow {
  /** Prompts with more input tokens than this use these rates. */
  thresholdTokens: number;
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd: number | null;
  cacheWritePerMillionUsd: number | null;
}

export interface PriceRow {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd: number | null;
  cacheWritePerMillionUsd: number | null;
  longContext?: LongContextPriceRow | null;
}

/**
 * Where a price came from:
 *   - `table`:    a `model_price_table` row (seeded or added by an operator)
 *   - `catalog`:  the built-in price list, when the table has no row
 *   - `free`:     self-hosted provider (Ollama) with no per-token charge
 *   - `fallback`: the model is unpriced; `price` is a conservative
 *                 stand-in (the provider's highest rates), never zero
 */
export type PriceSource = 'table' | 'catalog' | 'free' | 'fallback';

export interface ResolvedPrice {
  price: PriceRow;
  source: PriceSource;
  /** The price row's model ID (an alias or global profile of the requested one). */
  matchedModelId: string | null;
}

/** How long a looked-up price (or a miss) is reused before re-reading the table. */
export const PRICE_CACHE_TTL_MS = 5 * 60 * 1000;

interface TableRow {
  effectiveAt: Date;
  price: PriceRow;
}

interface CacheEntry {
  expiresAt: number;
  /** Rows for this model ID, newest first. Empty when the table has none. */
  rows: TableRow[];
}

const cache = new Map<string, CacheEntry>();

/** Drop cached prices (tests, or after writing price rows). */
export function clearPriceCache(): void {
  cache.clear();
}

const BEDROCK_PROFILE_PREFIX = /^(global|us|us-gov|eu|apac|jp|au|ca)\./;

/**
 * Model IDs to try for a price, best match first, each with the
 * multiplier to apply to that row's rates:
 *   - the ID as given;
 *   - without a date suffix (`claude-haiku-4-5-20251001`, `@20251001`,
 *     `gpt-4o-2024-08-06`) or a Bedrock version suffix (`-v1:0`);
 *   - on Bedrock, the global inference profile of a regional, geo or
 *     bare ID, with the regional premium on top.
 */
export function priceCandidates(
  providerKind: string,
  modelId: string,
): Array<{ modelId: string; multiplier: number }> {
  const out: Array<{ modelId: string; multiplier: number }> = [];
  const add = (id: string, multiplier: number) => {
    if (!out.some((c) => c.modelId === id)) out.push({ modelId: id, multiplier });
  };
  const undated = (id: string) =>
    id
      .replace(/-v\d+(?::\d+)?$/, '')
      .replace(/@\d{8}$/, '')
      .replace(/-\d{8}$/, '')
      .replace(/-\d{4}-\d{2}-\d{2}$/, '');

  add(modelId, 1);
  add(undated(modelId), 1);
  if (providerKind === 'bedrock') {
    const prefix = BEDROCK_PROFILE_PREFIX.exec(modelId)?.[1];
    if (prefix !== 'global') {
      const base = undated(modelId.replace(BEDROCK_PROFILE_PREFIX, ''));
      add(`global.${base}`, BEDROCK_REGIONAL_PREMIUM);
    }
  }
  return out;
}

function decimal(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function fromCatalog(p: ModelPrice): PriceRow {
  return {
    inputPerMillionUsd: p.input,
    outputPerMillionUsd: p.output,
    cacheReadPerMillionUsd: p.cacheRead,
    cacheWritePerMillionUsd: p.cacheWrite,
    longContext: p.longContext
      ? {
          thresholdTokens: p.longContext.thresholdTokens,
          inputPerMillionUsd: p.longContext.input,
          outputPerMillionUsd: p.longContext.output,
          cacheReadPerMillionUsd: p.longContext.cacheRead,
          cacheWritePerMillionUsd: p.longContext.cacheWrite,
        }
      : null,
  };
}

function scaled(price: PriceRow, k: number): PriceRow {
  if (k === 1) return price;
  const s = (n: number | null) => (n === null ? null : n * k);
  return {
    inputPerMillionUsd: price.inputPerMillionUsd * k,
    outputPerMillionUsd: price.outputPerMillionUsd * k,
    cacheReadPerMillionUsd: s(price.cacheReadPerMillionUsd),
    cacheWritePerMillionUsd: s(price.cacheWritePerMillionUsd),
    longContext: price.longContext
      ? {
          thresholdTokens: price.longContext.thresholdTokens,
          inputPerMillionUsd: price.longContext.inputPerMillionUsd * k,
          outputPerMillionUsd: price.longContext.outputPerMillionUsd * k,
          cacheReadPerMillionUsd: s(price.longContext.cacheReadPerMillionUsd),
          cacheWritePerMillionUsd: s(price.longContext.cacheWritePerMillionUsd),
        }
      : null,
  };
}

/** Newest catalog entry for a model in effect at `at`. */
function catalogPrice(providerKind: string, modelId: string, at: Date): PriceRow | null {
  let best: ModelPrice | null = null;
  for (const p of MODEL_PRICES) {
    if (p.providerKind !== providerKind || p.modelId !== modelId) continue;
    if (new Date(`${p.effectiveAt}T00:00:00Z`) > at) continue;
    if (!best || p.effectiveAt > best.effectiveAt) best = p;
  }
  // A model listed only with a future date still beats "unpriced".
  if (!best)
    best =
      MODEL_PRICES.find((p) => p.providerKind === providerKind && p.modelId === modelId) ?? null;
  return best ? fromCatalog(best) : null;
}

/**
 * The price used when nothing matches: the highest rate of each kind
 * across the provider's price list (Bedrock with the regional premium),
 * and cache reads charged at full input price. A turn on an unknown
 * model therefore costs at least as much as on any listed model, so USD
 * budgets and caps still trip, early rather than never.
 */
export function fallbackPrice(providerKind: string): PriceRow {
  const rows = MODEL_PRICES.filter((p) => p.providerKind === providerKind);
  const pool = rows.length ? rows : MODEL_PRICES;
  let input = 0;
  let output = 0;
  let cacheWrite = 0;
  for (const p of pool) {
    input = Math.max(input, p.input, p.longContext?.input ?? 0);
    output = Math.max(output, p.output, p.longContext?.output ?? 0);
    cacheWrite = Math.max(cacheWrite, p.cacheWrite ?? 0, p.longContext?.cacheWrite ?? 0);
  }
  const k = providerKind === 'bedrock' ? BEDROCK_REGIONAL_PREMIUM : 1;
  return {
    inputPerMillionUsd: input * k,
    outputPerMillionUsd: output * k,
    cacheReadPerMillionUsd: input * k,
    cacheWritePerMillionUsd: Math.max(cacheWrite, input * 1.25) * k,
    longContext: null,
  };
}

async function tableRows(
  organizationId: string,
  providerKind: string,
  modelId: string,
): Promise<TableRow[]> {
  const key = `${providerKind}/${modelId}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) return hit.rows;

  const rows = await withTenant(organizationId, (tx) =>
    tx.modelPriceTable.findMany({
      where: { providerKind, modelId },
      orderBy: { effectiveAt: 'desc' },
    }),
  );
  const parsed: TableRow[] = rows.map((r: any) => ({
    effectiveAt: r.effectiveAt,
    price: {
      inputPerMillionUsd: Number(r.inputPerMillionUsd),
      outputPerMillionUsd: Number(r.outputPerMillionUsd),
      cacheReadPerMillionUsd: decimal(r.cacheReadPerMillionUsd),
      cacheWritePerMillionUsd: decimal(r.cacheWritePerMillionUsd),
      longContext:
        r.longContextThresholdTokens != null &&
        r.longContextInputPerMillionUsd != null &&
        r.longContextOutputPerMillionUsd != null
          ? {
              thresholdTokens: Number(r.longContextThresholdTokens),
              inputPerMillionUsd: Number(r.longContextInputPerMillionUsd),
              outputPerMillionUsd: Number(r.longContextOutputPerMillionUsd),
              cacheReadPerMillionUsd: decimal(r.longContextCacheReadPerMillionUsd),
              cacheWritePerMillionUsd: decimal(r.longContextCacheWritePerMillionUsd),
            }
          : null,
    },
  }));
  cache.set(key, { expiresAt: now + PRICE_CACHE_TTL_MS, rows: parsed });
  return parsed;
}

/**
 * Price a model for a turn that ran at `occurredAt`. Never returns a
 * zero price for a model it doesn't know: see `PriceSource`.
 *
 * Lookup order, for each candidate ID (see `priceCandidates`): the price
 * table row in effect at `occurredAt`, then the built-in price list.
 * Table reads (hits and misses) are cached for `PRICE_CACHE_TTL_MS`, so
 * a row inserted at runtime is used within that window.
 */
export async function priceFor(
  organizationId: string,
  providerKind: string,
  modelId: string,
  occurredAt: Date,
): Promise<ResolvedPrice> {
  const candidates = priceCandidates(providerKind, modelId);
  for (const c of candidates) {
    const rows = await tableRows(organizationId, providerKind, c.modelId);
    const row = rows.find((r) => r.effectiveAt.getTime() <= occurredAt.getTime());
    if (row)
      return { price: scaled(row.price, c.multiplier), source: 'table', matchedModelId: c.modelId };
  }
  for (const c of candidates) {
    const p = catalogPrice(providerKind, c.modelId, occurredAt);
    if (p) return { price: scaled(p, c.multiplier), source: 'catalog', matchedModelId: c.modelId };
  }
  if (providerKind === 'ollama') {
    return {
      price: {
        inputPerMillionUsd: 0,
        outputPerMillionUsd: 0,
        cacheReadPerMillionUsd: null,
        cacheWritePerMillionUsd: null,
      },
      source: 'free',
      matchedModelId: null,
    };
  }
  return { price: fallbackPrice(providerKind), source: 'fallback', matchedModelId: null };
}

/**
 * USD for one model call. `usage.inputTokens` is the uncached remainder
 * (see `extractUsage`), so the three input buckets are disjoint and each
 * is priced once: uncached input at the input rate, cache reads at the
 * cache-read rate, cache writes at the cache-write rate (1.25x for the
 * 5-minute TTL). A price row without a cache rate charges those tokens
 * at the input rate, so a missing rate never makes a call look cheaper
 * than it was. When the row has a long-context tier and the whole prompt
 * (uncached + cache read + cache write) is over its threshold, every
 * bucket of the call uses the long-context rates.
 */
export function estimateUsd(price: PriceRow, usage: Usage): number {
  const m = (n: number, perM: number): number => (n / 1_000_000) * perM;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const prompt = usage.inputTokens + cacheRead + cacheWrite;
  const rates =
    price.longContext && prompt > price.longContext.thresholdTokens ? price.longContext : price;
  let total = 0;
  total += m(usage.inputTokens, rates.inputPerMillionUsd);
  total += m(usage.outputTokens, rates.outputPerMillionUsd);
  total += m(cacheRead, rates.cacheReadPerMillionUsd ?? rates.inputPerMillionUsd);
  total += m(cacheWrite, rates.cacheWritePerMillionUsd ?? rates.inputPerMillionUsd);
  return total;
}
