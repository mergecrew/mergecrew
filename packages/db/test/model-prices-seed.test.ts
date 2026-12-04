import { describe, expect, it } from 'vitest';
import { seedModelPrices, type PriceSeedClient } from '../src/model-prices-seed.js';
import { MODEL_PRICES, type ModelPrice } from '../src/model-prices.js';

/** In-memory model_price_table keyed by its primary key. */
function fakeTable() {
  const rows: Array<Record<string, any>> = [];
  const client: PriceSeedClient = {
    modelPriceTable: {
      async findFirst({ where }) {
        const match = rows
          .filter(
            (r) =>
              r.providerKind === where.providerKind &&
              r.modelId === where.modelId &&
              r.effectiveAt.getTime() <= where.effectiveAt.lte.getTime(),
          )
          .sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime())[0];
        return (match as any) ?? null;
      },
      async create({ data }) {
        rows.push({ ...data });
        return data;
      },
    },
  };
  return { rows, client };
}

const opus = (effectiveAt: string, input: number, output: number): ModelPrice => ({
  providerKind: 'anthropic',
  modelId: 'claude-opus-4-7',
  effectiveAt,
  input,
  output,
  cacheRead: input / 10,
  cacheWrite: input * 1.25,
});

describe('seedModelPrices', () => {
  it('seeds every listed price into an empty table', async () => {
    const { rows, client } = fakeTable();
    const res = await seedModelPrices(client);
    expect(res.inserted).toHaveLength(MODEL_PRICES.length);
    expect(rows).toHaveLength(MODEL_PRICES.length);
  });

  it('is a no-op the second time', async () => {
    const { rows, client } = fakeTable();
    await seedModelPrices(client);
    const again = await seedModelPrices(client);
    expect(again.inserted).toEqual([]);
    expect(again.unchanged).toHaveLength(MODEL_PRICES.length);
    expect(rows).toHaveLength(MODEL_PRICES.length);
  });

  it('adds a new dated row for a changed price and keeps the old one', async () => {
    const { rows, client } = fakeTable();
    await seedModelPrices(client, [opus('2026-01-01', 15, 75)]);
    const res = await seedModelPrices(client, [opus('2026-12-03', 5, 25)]);
    expect(res.inserted).toEqual(['anthropic/claude-opus-4-7@2026-12-03']);
    expect(
      rows.map((r) => [r.effectiveAt.toISOString().slice(0, 10), r.inputPerMillionUsd]),
    ).toEqual([
      ['2026-01-01', 15],
      ['2026-12-03', 5],
    ]);
  });

  it('never rewrites a row that already exists for the same date', async () => {
    const { rows, client } = fakeTable();
    await seedModelPrices(client, [opus('2026-12-03', 15, 75)]);
    const res = await seedModelPrices(client, [opus('2026-12-03', 5, 25)]);
    expect(res.conflicts).toEqual(['anthropic/claude-opus-4-7@2026-12-03']);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.inputPerMillionUsd).toBe(15);
  });

  it('treats Decimal strings from the database as equal numbers', async () => {
    const { rows, client } = fakeTable();
    await seedModelPrices(client, [opus('2026-12-03', 5, 25)]);
    for (const k of Object.keys(rows[0]!)) {
      if (typeof rows[0]![k] === 'number') rows[0]![k] = rows[0]![k].toFixed(6);
    }
    const res = await seedModelPrices(client, [opus('2026-12-03', 5, 25)]);
    expect(res.unchanged).toHaveLength(1);
  });
});
