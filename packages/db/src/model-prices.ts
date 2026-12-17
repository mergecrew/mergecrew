/**
 * Built-in model price list. The seed writes it to `model_price_table`
 * and the LLM pricing code falls back to it when the table has no row
 * for a model, so a deployment that never ran the seed still prices
 * the models it ships defaults for.
 *
 * Prices are USD per million tokens at the providers' standard rates
 * (no batch, priority or fast-mode pricing). Cache writes are the
 * 5-minute TTL rate (1.25x input on Anthropic). Cache reads come from
 * each model's price sheet (0.1x input on most Claude models, less on
 * the newest ones).
 *
 * Sources, checked on `PRICES_LAST_VERIFIED`:
 *   - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 *   - OpenAI:    https://developers.openai.com/api/docs/pricing
 *   - Bedrock:   Claude rows use Anthropic's list price for global
 *     inference profiles; regional / geo profiles carry a 10% premium
 *     (see the "Cloud platform pricing" note on the Anthropic page).
 *     Amazon Ergo: the Bedrock model card,
 *     https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
 *
 * Changing a price: edit the row and set its `effectiveAt` to the day
 * the new price applies. Re-seeding inserts a new row with that date
 * and leaves the old row in place, so turns are always priced with the
 * rate that applied when they ran.
 */

/** Day the prices below were last checked against the sources above. */
export const PRICES_LAST_VERIFIED = '2026-12-04';

/**
 * Bedrock's regional and geo (`us.`, `eu.`, ...) inference profiles cost
 * 10% more than global ones for Claude 4.5 and later.
 */
export const BEDROCK_REGIONAL_PREMIUM = 1.1;

export interface LongContextPrice {
  /** Prompts with more input tokens than this use the long-context rates. */
  thresholdTokens: number;
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface ModelPrice {
  providerKind: 'anthropic' | 'openai' | 'bedrock' | 'ollama';
  modelId: string;
  /** ISO date the price applies from. */
  effectiveAt: string;
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  longContext?: LongContextPrice;
}

const SEEDED = '2026-01-01';
const REVISED = '2026-12-03';
const ERGO_LAUNCH = '2026-12-01';
const ASTRA_6_3_LAUNCH = '2026-12-11';

/** Anthropic first-party rates, reused for Bedrock global profiles. */
const CLAUDE: Record<string, Omit<ModelPrice, 'providerKind' | 'modelId' | 'effectiveAt'>> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    longContext: {
      thresholdTokens: 100_000,
      input: 0.5,
      output: 2.5,
      cacheRead: 0.05,
      cacheWrite: 0.625,
    },
  },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/** Rows whose price is unchanged since the first seed keep that date. */
const CLAUDE_SEEDED_UNCHANGED = new Set(['claude-sonnet-4-6']);

/** Bedrock models offered as global inference profiles. */
const BEDROCK_GLOBAL = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-opus-4-7',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
];

function scale(p: number | null, k: number): number | null {
  return p === null ? null : Math.round(p * k * 1_000_000) / 1_000_000;
}

function regional(id: string): Omit<ModelPrice, 'providerKind' | 'modelId' | 'effectiveAt'> {
  const p = CLAUDE[id]!;
  const k = BEDROCK_REGIONAL_PREMIUM;
  return {
    input: scale(p.input, k)!,
    output: scale(p.output, k)!,
    cacheRead: scale(p.cacheRead, k),
    cacheWrite: scale(p.cacheWrite, k),
  };
}

export const MODEL_PRICES: readonly ModelPrice[] = [
  ...Object.entries(CLAUDE).map(([modelId, p]) => ({
    providerKind: 'anthropic' as const,
    modelId,
    effectiveAt: CLAUDE_SEEDED_UNCHANGED.has(modelId) ? SEEDED : REVISED,
    ...p,
  })),

  // OpenAI. GPT-6 models have a long-context tier above 272K input
  // tokens and charge for cache writes; older models don't.
  {
    providerKind: 'openai',
    modelId: 'gpt-6.3-astra',
    effectiveAt: ASTRA_6_3_LAUNCH,
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    longContext: {
      thresholdTokens: 272_000,
      input: 16,
      output: 60,
      cacheRead: 0.8,
      cacheWrite: 20,
    },
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-6.2-astra',
    effectiveAt: REVISED,
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    longContext: {
      thresholdTokens: 272_000,
      input: 16,
      output: 60,
      cacheRead: 0.8,
      cacheWrite: 20,
    },
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-6.2-sol',
    effectiveAt: REVISED,
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    longContext: { thresholdTokens: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-6.1-terra',
    effectiveAt: REVISED,
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
    longContext: {
      thresholdTokens: 272_000,
      input: 2,
      output: 7.5,
      cacheRead: 0.1,
      cacheWrite: 2.5,
    },
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-6-luna',
    effectiveAt: REVISED,
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    longContext: {
      thresholdTokens: 272_000,
      input: 0.2,
      output: 0.75,
      cacheRead: 0.02,
      cacheWrite: 0.25,
    },
  },
  // Retired or being retired (GPT-5 on 2026-12-11, GPT-4o in January
  // 2027); kept so turns that ran on them stay priced.
  {
    providerKind: 'openai',
    modelId: 'gpt-5',
    effectiveAt: REVISED,
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: null,
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-5-mini',
    effectiveAt: REVISED,
    input: 0.25,
    output: 2,
    cacheRead: 0.025,
    cacheWrite: null,
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-4o',
    effectiveAt: REVISED,
    input: 2.5,
    output: 10,
    cacheRead: 1.25,
    cacheWrite: null,
  },
  {
    providerKind: 'openai',
    modelId: 'gpt-4o-mini',
    effectiveAt: REVISED,
    input: 0.15,
    output: 0.6,
    cacheRead: 0.075,
    cacheWrite: null,
  },
  {
    providerKind: 'openai',
    modelId: 'text-embedding-3-small',
    effectiveAt: SEEDED,
    input: 0.02,
    output: 0,
    cacheRead: null,
    cacheWrite: null,
  },
  {
    providerKind: 'openai',
    modelId: 'text-embedding-3-large',
    effectiveAt: REVISED,
    input: 0.13,
    output: 0,
    cacheRead: null,
    cacheWrite: null,
  },

  // Bedrock global inference profiles at Anthropic's list price.
  ...BEDROCK_GLOBAL.map((id) => ({
    providerKind: 'bedrock' as const,
    modelId: `global.anthropic.${id}`,
    effectiveAt: REVISED,
    ...CLAUDE[id]!,
  })),
  // Amazon Ergo 1.0, global profile. The `us.` profile is 10% more,
  // which the regional premium applied in pricing covers. Cache writes
  // use Bedrock's 30-minute TTL rate, the only one it lists for Ergo.
  {
    providerKind: 'bedrock',
    modelId: 'global.amazon.ergo-1.0',
    effectiveAt: ERGO_LAUNCH,
    input: 1,
    output: 3,
    cacheRead: 0.03,
    cacheWrite: 1.25,
  },
  // Bare in-Region IDs seeded before inference profiles were required;
  // corrected to the regional rate.
  {
    providerKind: 'bedrock',
    modelId: 'anthropic.claude-opus-4-7',
    effectiveAt: REVISED,
    ...regional('claude-opus-4-7'),
  },
  {
    providerKind: 'bedrock',
    modelId: 'anthropic.claude-sonnet-4-6',
    effectiveAt: REVISED,
    ...regional('claude-sonnet-4-6'),
  },

  // Self-hosted: no per-token charge.
  {
    providerKind: 'ollama',
    modelId: 'qwen3:32b',
    effectiveAt: SEEDED,
    input: 0,
    output: 0,
    cacheRead: null,
    cacheWrite: null,
  },
];
