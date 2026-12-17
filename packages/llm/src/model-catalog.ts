/**
 * What each known model can do and how large its requests can be. Feeds
 * `capabilitiesFor()` (routing) and the default `max_tokens` a turn asks
 * for. Models not listed here fall back to the prefix rules in
 * `capabilitiesFor()`.
 *
 * Sources, checked on `MODEL_CATALOG_REVIEWED`:
 *   - Claude: https://platform.claude.com/docs/en/about-claude/models/overview
 *     and the prompt caching docs (minimum cacheable prompt per model)
 *   - OpenAI: https://developers.openai.com/api/docs/models
 */

export const MODEL_CATALOG_REVIEWED = '2026-12-04';

/**
 * - `adaptive-only`: adaptive thinking (or provider-managed reasoning)
 *   is the only thinking mode; `budget_tokens` is a 400.
 * - `adaptive`: adaptive thinking recommended, `budget_tokens` still
 *   accepted (Claude 4.6).
 * - `budget`: manual `budget_tokens` thinking only (Claude 4.5).
 * - `none`: no thinking / reasoning.
 */
export type ThinkingMode = 'adaptive-only' | 'adaptive' | 'budget' | 'none';

export interface ModelSpec {
  /** Input + output tokens the model accepts in one request. */
  contextWindow: number;
  /** Largest `max_tokens` the synchronous API accepts. */
  maxOutputTokens: number;
  thinking: ThinkingMode;
  /** Thinking can be turned off (`thinking: {type: "disabled"}`, or reasoning effort `none`). */
  thinkingCanBeDisabled: boolean;
  /** Accepts non-default `temperature` / `top_p` / `top_k`. */
  samplingParams: boolean;
  vision: boolean;
  /**
   * Shortest prompt prefix the prompt cache stores; shorter prefixes are
   * silently not cached. Undefined when the provider caches implicitly
   * or the value is not published or tracked.
   */
  minCacheableTokens?: number;
}

const M = 1_000_000;
const K = 1_000;

const claude = (s: Omit<ModelSpec, 'vision'>): ModelSpec => ({ vision: true, ...s });

/** Claude models by family ID (the first-party alias). */
const CLAUDE: Record<string, ModelSpec> = {
  'claude-fable-5-2': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
  }),
  'claude-fable-5-1': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-fable-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-mythos-5-1': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-mythos-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-opus-5-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-opus-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: true,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-opus-4-8': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: true,
    samplingParams: false,
    minCacheableTokens: 1024,
  }),
  'claude-opus-4-7': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: true,
    samplingParams: false,
    minCacheableTokens: 2048,
  }),
  'claude-opus-4-6': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive',
    thinkingCanBeDisabled: true,
    samplingParams: true,
    minCacheableTokens: 4096,
  }),
  'claude-opus-4-5': claude({
    contextWindow: 200 * K,
    maxOutputTokens: 64 * K,
    thinking: 'budget',
    thinkingCanBeDisabled: true,
    samplingParams: true,
    minCacheableTokens: 4096,
  }),
  // Sonnet 5.5 turns thinking off only with `between_tools`, not `disabled`.
  'claude-sonnet-5-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-sonnet-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: true,
    samplingParams: false,
    minCacheableTokens: 1024,
  }),
  'claude-sonnet-4-6': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive',
    thinkingCanBeDisabled: true,
    samplingParams: true,
    minCacheableTokens: 1024,
  }),
  'claude-sonnet-4-5': claude({
    contextWindow: 200 * K,
    maxOutputTokens: 64 * K,
    thinking: 'budget',
    thinkingCanBeDisabled: true,
    samplingParams: true,
    minCacheableTokens: 1024,
  }),
  'claude-haiku-5-5': claude({
    contextWindow: M,
    maxOutputTokens: 128 * K,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: true,
    samplingParams: false,
    minCacheableTokens: 512,
  }),
  'claude-haiku-4-5': claude({
    contextWindow: 200 * K,
    maxOutputTokens: 64 * K,
    thinking: 'budget',
    thinkingCanBeDisabled: true,
    samplingParams: true,
    minCacheableTokens: 4096,
  }),
};

/** OpenAI models. All GPT-6 models are reasoning models with a 1.05M context and 128K output. */
const gpt6 = (thinkingCanBeDisabled: boolean): ModelSpec => ({
  contextWindow: 1_050_000,
  maxOutputTokens: 128 * K,
  thinking: 'adaptive-only',
  thinkingCanBeDisabled,
  samplingParams: false,
  vision: true,
});

const OPENAI: Record<string, ModelSpec> = {
  'gpt-6.3-astra': gpt6(false),
  'gpt-6.2-astra': gpt6(false),
  'gpt-6.2-sol': gpt6(false),
  'gpt-6.1-terra': gpt6(true),
  'gpt-6-luna': gpt6(true),
};

/**
 * Amazon models on Bedrock, by base model ID (no inference-profile prefix).
 * Ergo 1.0: text in, reasoning always on (effort `none` is a 400), served
 * only through the `global.` and `us.` inference profiles.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
 */
const AMAZON: Record<string, ModelSpec> = {
  'amazon.ergo-1.0': {
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    thinking: 'adaptive-only',
    thinkingCanBeDisabled: false,
    samplingParams: false,
    vision: false,
  },
};

const BEDROCK_PROFILE_PREFIX = /^(?:global|us|us-gov|eu|apac|jp|au|ca)\./;

const BEDROCK_PREFIX = /^(?:(?:global|us|us-gov|eu|apac|jp|au|ca)\.)?anthropic\./;

/** The first-party family ID for a Claude model ID (alias, dated, Bedrock or Vertex form). */
export function claudeFamilyId(modelId: string): string {
  return modelId
    .replace(BEDROCK_PREFIX, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/@\d{8}$/, '')
    .replace(/-\d{8}$/, '');
}

/** Catalog entry for a model, or undefined when it isn't listed. */
export function modelSpec(providerKind: string, modelId: string): ModelSpec | undefined {
  if (providerKind === 'anthropic' || (providerKind === 'bedrock' && modelId.includes('claude'))) {
    return CLAUDE[claudeFamilyId(modelId)];
  }
  if (providerKind === 'openai') return OPENAI[modelId.replace(/-\d{4}-\d{2}-\d{2}$/, '')];
  if (providerKind === 'bedrock') return AMAZON[modelId.replace(BEDROCK_PROFILE_PREFIX, '')];
  return undefined;
}

/**
 * The largest `max_tokens` we send without streaming. The Anthropic SDK
 * refuses a non-streaming request it expects to run past ten minutes
 * (about 21,333 output tokens); staying under it also keeps a single
 * blocking HTTP call to a sane length on every provider.
 */
export const NON_STREAMING_MAX_OUTPUT_TOKENS = 21_000;

/**
 * Default `max_tokens` for a turn when the caller doesn't set one: the
 * model's output limit, capped at `NON_STREAMING_MAX_OUTPUT_TOKENS`.
 * Unknown models get 4096.
 */
export function defaultMaxTokens(providerKind: string, modelId: string): number {
  const spec = modelSpec(providerKind, modelId);
  return spec ? Math.min(spec.maxOutputTokens, NON_STREAMING_MAX_OUTPUT_TOKENS) : 4096;
}
