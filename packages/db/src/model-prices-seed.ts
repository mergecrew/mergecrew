import { MODEL_PRICES, type ModelPrice } from './model-prices.js';

/** The slice of the Prisma client the price seed needs (fakeable in tests). */
export interface PriceSeedClient {
  modelPriceTable: {
    findFirst(args: {
      where: { providerKind: string; modelId: string; effectiveAt: { lte: Date } };
      orderBy: { effectiveAt: 'desc' };
    }): Promise<PriceRowLike | null>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
}

interface PriceRowLike {
  effectiveAt: Date;
  inputPerMillionUsd: unknown;
  outputPerMillionUsd: unknown;
  cacheReadPerMillionUsd: unknown;
  cacheWritePerMillionUsd: unknown;
  longContextThresholdTokens?: number | null;
  longContextInputPerMillionUsd?: unknown;
  longContextOutputPerMillionUsd?: unknown;
  longContextCacheReadPerMillionUsd?: unknown;
  longContextCacheWritePerMillionUsd?: unknown;
}

export interface PriceSeedResult {
  inserted: string[];
  unchanged: string[];
  /** Same `effectiveAt` already stored with different prices: left alone. */
  conflicts: string[];
}

function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function columns(p: ModelPrice): Record<string, number | null> {
  return {
    inputPerMillionUsd: p.input,
    outputPerMillionUsd: p.output,
    cacheReadPerMillionUsd: p.cacheRead,
    cacheWritePerMillionUsd: p.cacheWrite,
    longContextThresholdTokens: p.longContext?.thresholdTokens ?? null,
    longContextInputPerMillionUsd: p.longContext?.input ?? null,
    longContextOutputPerMillionUsd: p.longContext?.output ?? null,
    longContextCacheReadPerMillionUsd: p.longContext?.cacheRead ?? null,
    longContextCacheWritePerMillionUsd: p.longContext?.cacheWrite ?? null,
  };
}

function samePrice(row: PriceRowLike, want: Record<string, number | null>): boolean {
  return Object.entries(want).every(
    ([k, v]) => num((row as unknown as Record<string, unknown>)[k]) === v,
  );
}

/**
 * Write the built-in price list to `model_price_table` without touching
 * existing rows. For each model, the row in effect at the price's
 * `effectiveAt` is compared with the list: when it differs (or there is
 * none) a new row is inserted with that date, so a corrected price takes
 * over from then on and older turns keep the rate they were priced at.
 */
export async function seedModelPrices(
  client: PriceSeedClient,
  prices: readonly ModelPrice[] = MODEL_PRICES,
): Promise<PriceSeedResult> {
  const result: PriceSeedResult = { inserted: [], unchanged: [], conflicts: [] };
  for (const p of prices) {
    const key = `${p.providerKind}/${p.modelId}@${p.effectiveAt}`;
    const effectiveAt = new Date(`${p.effectiveAt}T00:00:00Z`);
    const want = columns(p);
    const current = await client.modelPriceTable.findFirst({
      where: {
        providerKind: p.providerKind,
        modelId: p.modelId,
        effectiveAt: { lte: effectiveAt },
      },
      orderBy: { effectiveAt: 'desc' },
    });
    if (current && samePrice(current, want)) {
      result.unchanged.push(key);
      continue;
    }
    if (current && current.effectiveAt.getTime() === effectiveAt.getTime()) {
      result.conflicts.push(key);
      continue;
    }
    await client.modelPriceTable.create({
      data: { providerKind: p.providerKind, modelId: p.modelId, effectiveAt, ...want },
    });
    result.inserted.push(key);
  }
  return result;
}
