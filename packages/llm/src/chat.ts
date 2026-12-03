import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage, AIMessage } from '@langchain/core/messages';
import type { ProviderRegistry } from './registry.js';
import type { Usage } from './types.js';
import { hasVisionContent } from './vision.js';

/**
 * One chat invocation against a provider/model. Produced after `chat()` runs.
 * Used by `onTurn` to persist `LlmInvocation` rows (or anything else).
 */
export interface ChatTurnRecord {
  providerId: string;
  modelId: string;
  usage: Usage;
  latencyMs: number;
}

export interface ChatResult {
  content: string;
  usage: Usage;
  providerId: string;
  modelId: string;
  latencyMs: number;
  /** Original AIMessage in case the caller needs raw fields (tool calls, etc). */
  message: AIMessage;
}

interface ChatBaseOptions {
  providerId: string;
  modelId: string;
  messages: BaseMessage[];
  signal?: AbortSignal;
  /** Persist the turn (LlmInvocation row, telemetry, …). Awaited if Promise. */
  onTurn?: (record: ChatTurnRecord) => Promise<void> | void;
}

interface ChatViaRegistry extends ChatBaseOptions {
  registry: ProviderRegistry;
  maxTokens?: number;
  temperature?: number;
}

interface ChatViaModel extends ChatBaseOptions {
  /** Pre-built model — used by tests to inject a fake model. */
  model: BaseChatModel;
}

export type ChatOptions = ChatViaRegistry | ChatViaModel;

/**
 * Provider-agnostic chat call. Wraps LangChain's `BaseChatModel.invoke()`,
 * extracts a normalized `Usage`, and lets the caller persist the invocation
 * via `onTurn` — which is how the runner writes `LlmInvocation` rows.
 *
 * Two ways to call:
 *   - `chat({ registry, providerId, modelId, ... })` — production path
 *   - `chat({ model, providerId, modelId, ... })`    — pre-built model
 *     (used by tests with a `FakeListChatModel` so we don't need API keys)
 */
export async function chat(opts: ChatOptions): Promise<ChatResult> {
  // Preflight: when messages contain an image_url block, ensure the chosen
  // model is vision-capable. Skipped when the caller supplied a pre-built
  // `model` (test path) — capability metadata isn't available there.
  if ('registry' in opts && hasVisionContent(opts.messages)) {
    const cap = opts.registry.capabilities(opts.providerId, opts.modelId);
    if (!cap.vision) {
      throw new Error(
        `model ${opts.providerId}/${opts.modelId} does not support vision input; pick a vision-capable model`,
      );
    }
  }

  const model =
    'model' in opts
      ? opts.model
      : opts.registry.buildModel(opts.providerId, opts.modelId, {
          maxTokens: opts.maxTokens,
          temperature: opts.temperature,
        });

  const startedAt = Date.now();
  const res = (await model.invoke(opts.messages, { signal: opts.signal })) as AIMessage;
  const latencyMs = Date.now() - startedAt;

  const usage = extractUsage(res);
  const content = messageText(res);

  if (opts.onTurn) {
    await opts.onTurn({
      providerId: opts.providerId,
      modelId: opts.modelId,
      usage,
      latencyMs,
    });
  }

  return {
    content,
    usage,
    providerId: opts.providerId,
    modelId: opts.modelId,
    latencyMs,
    message: res,
  };
}

/**
 * Text of a reply. Adaptive-thinking models return a block array that
 * starts with `thinking` blocks, so keep only the text blocks; fall back
 * to the raw JSON when there are none (e.g. a tool-call-only reply).
 */
function messageText(msg: AIMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  const text = msg.content
    .map((c: any) => (typeof c === 'string' ? c : c.type === 'text' ? c.text : ''))
    .filter(Boolean)
    .join('');
  return text || JSON.stringify(msg.content);
}

/**
 * Extract a normalized `Usage` from a LangChain AIMessage's `usage_metadata`.
 *
 * LangChain reports `input_tokens` as the *whole* prompt: for Anthropic and
 * Bedrock it adds cache reads and cache writes back in, and OpenAI's
 * `prompt_tokens` already includes cached tokens. `Usage.inputTokens` is
 * the uncached remainder (the API's own `input_tokens`), so each token is
 * counted once and priced at its own rate: uncached input, cache read and
 * cache write are disjoint and sum to the prompt size.
 */
export function extractUsage(msg: AIMessage): Usage {
  const meta = (msg as unknown as { usage_metadata?: Record<string, any> }).usage_metadata ?? {};
  const promptTokens = Number(meta.input_tokens ?? 0);
  const outputTokens = Number(meta.output_tokens ?? 0);
  const totalTokens = Number(meta.total_tokens ?? promptTokens + outputTokens);
  const inputDetails = meta.input_token_details ?? {};
  const outputDetails = meta.output_token_details ?? {};
  const cacheReadTokens = Number(inputDetails.cache_read ?? 0);
  const cacheWriteTokens = Number(inputDetails.cache_creation ?? 0);
  const reasoning = outputDetails.reasoning;
  return {
    inputTokens: Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens),
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoning != null ? { thinkingTokens: Number(reasoning) } : {}),
    totalTokens,
  };
}

/** Whole prompt size: uncached input plus cache reads and writes. */
export function promptTokens(usage: Usage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}
