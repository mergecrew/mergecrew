import { withTenant } from '@mergecrew/db';
import type { Usage } from './types.js';

export interface PriceRow {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd: number | null;
  cacheWritePerMillionUsd: number | null;
}

const cache = new Map<string, PriceRow>();

export async function priceFor(
  organizationId: string,
  providerKind: string,
  modelId: string,
  occurredAt: Date,
): Promise<PriceRow | null> {
  const key = `${providerKind}/${modelId}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const row = await withTenant(organizationId, async (tx) => {
    const r = await tx.modelPriceTable.findFirst({
      where: { providerKind, modelId, effectiveAt: { lte: occurredAt } },
      orderBy: { effectiveAt: 'desc' },
    });
    return r;
  });
  if (!row) return null;
  const out: PriceRow = {
    inputPerMillionUsd: Number(row.inputPerMillionUsd),
    outputPerMillionUsd: Number(row.outputPerMillionUsd),
    cacheReadPerMillionUsd: row.cacheReadPerMillionUsd === null ? null : Number(row.cacheReadPerMillionUsd),
    cacheWritePerMillionUsd: row.cacheWritePerMillionUsd === null ? null : Number(row.cacheWritePerMillionUsd),
  };
  cache.set(key, out);
  return out;
}

/**
 * USD for one model call. `usage.inputTokens` is the uncached remainder
 * (see `extractUsage`), so the three input buckets are disjoint and each
 * is priced once: uncached input at the input rate, cache reads at the
 * cache-read rate (~0.1x on Anthropic), cache writes at the cache-write
 * rate (1.25x for the 5-minute TTL). A price row without a cache rate
 * charges those tokens at the input rate, so a missing row never makes a
 * call look cheaper than it was.
 */
export function estimateUsd(price: PriceRow, usage: Usage): number {
  const m = (n: number, perM: number): number => (n / 1_000_000) * perM;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  let total = 0;
  total += m(usage.inputTokens, price.inputPerMillionUsd);
  total += m(usage.outputTokens, price.outputPerMillionUsd);
  total += m(cacheRead, price.cacheReadPerMillionUsd ?? price.inputPerMillionUsd);
  total += m(cacheWrite, price.cacheWritePerMillionUsd ?? price.inputPerMillionUsd);
  return total;
}
