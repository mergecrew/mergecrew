import type { ModelCapability } from '@mergecrew/domain';

export interface Usage {
  /** Uncached input tokens, billed at the full input rate. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from the prompt cache (~0.1x input on Anthropic). */
  cacheReadTokens?: number;
  /** Input tokens written to the prompt cache (1.25x input, 5-minute TTL). */
  cacheWriteTokens?: number;
  thinkingTokens?: number;
  totalTokens: number;
}

export interface LlmProfile {
  id: string;
  name: string;
  preferenceOrder: string[];
  capabilityRouting: Record<string, ModelCapability>;
}
