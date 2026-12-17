import { describe, expect, it } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import {
  MODEL_CATALOG_REVIEWED,
  NON_STREAMING_MAX_OUTPUT_TOKENS,
  capabilitiesFor,
  claudeFamilyId,
  defaultMaxTokens,
  isTruncatedReply,
  modelSpec,
} from '../src/index.js';

const cfg = (kind: 'anthropic' | 'openai' | 'bedrock' | 'ollama') => ({
  id: 'p',
  kind,
  models: [],
});

describe('model catalog', () => {
  it('resolves alias, dated, Bedrock and Vertex IDs to one Claude family', () => {
    for (const id of [
      'claude-haiku-4-5',
      'claude-haiku-4-5-20251001',
      'claude-haiku-4-5@20251001',
      'anthropic.claude-haiku-4-5-20251001-v1:0',
      'global.anthropic.claude-haiku-4-5',
    ]) {
      expect(claudeFamilyId(id)).toBe('claude-haiku-4-5');
    }
  });

  it('describes the Claude 5.5 models: 1M context, 128K output, 512-token cache minimum', () => {
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      expect(modelSpec('anthropic', id)).toMatchObject({
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        thinking: 'adaptive-only',
        samplingParams: false,
        minCacheableTokens: 512,
      });
    }
    // Opus 5.5 can't turn thinking off; Haiku 5.5 can.
    expect(modelSpec('anthropic', 'claude-opus-5-5')!.thinkingCanBeDisabled).toBe(false);
    expect(modelSpec('anthropic', 'claude-haiku-5-5')!.thinkingCanBeDisabled).toBe(true);
    expect(modelSpec('bedrock', 'global.anthropic.claude-opus-5-5')).toEqual(
      modelSpec('anthropic', 'claude-opus-5-5'),
    );
  });

  it('keeps the older limits for Haiku 4.5', () => {
    expect(modelSpec('anthropic', 'claude-haiku-4-5-20251001')).toMatchObject({
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      thinking: 'budget',
      minCacheableTokens: 4096,
    });
  });

  it('raises the default max_tokens to the non-streaming ceiling for catalogued models', () => {
    expect(defaultMaxTokens('anthropic', 'claude-opus-5-5')).toBe(NON_STREAMING_MAX_OUTPUT_TOKENS);
    expect(defaultMaxTokens('openai', 'gpt-6-luna')).toBe(NON_STREAMING_MAX_OUTPUT_TOKENS);
    expect(defaultMaxTokens('ollama', 'qwen3:4b')).toBe(4096);
    // Under the Anthropic SDK's 10-minute non-streaming estimate (128K tokens/hour).
    expect((60 * 60 * NON_STREAMING_MAX_OUTPUT_TOKENS) / 128_000).toBeLessThan(10 * 60);
  });

  // Only a reminder: CI must never fail because of the calendar alone,
  // so an old review date logs a warning instead of failing.
  it('records a valid review date, and warns when it is over 180 days old', () => {
    const reviewedAt = Date.parse(`${MODEL_CATALOG_REVIEWED}T00:00:00Z`);
    expect(Number.isNaN(reviewedAt), MODEL_CATALOG_REVIEWED).toBe(false);
    const ageDays = (Date.now() - reviewedAt) / 86_400_000;
    if (ageDays > 180) {
      console.warn(
        `The model catalog was last reviewed ${Math.floor(ageDays)} days ago. ` +
          'Re-check packages/llm/src/model-catalog.ts against the provider model pages and bump MODEL_CATALOG_REVIEWED.',
      );
    }
  });
});

describe('capabilitiesFor', () => {
  it('reports 1M context, thinking and reasoning for current Claude models, Fable included', () => {
    for (const id of ['claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1']) {
      expect(capabilitiesFor(cfg('anthropic'), id)).toMatchObject({
        tools: true,
        vision: true,
        thinking: true,
        reasoning: true,
        promptCache: true,
        longContext: 1_000_000,
      });
    }
  });

  it('keeps 200K and budget thinking for Haiku 4.5', () => {
    const c = capabilitiesFor(cfg('anthropic'), 'claude-haiku-4-5');
    expect(c).toMatchObject({ thinking: true, longContext: 200_000 });
    expect(c.reasoning).toBeUndefined();
  });

  it('describes GPT-6 and only matches o-series IDs, not every model starting with "o"', () => {
    for (const id of ['gpt-6.3-astra', 'gpt-6.2-astra']) {
      expect(capabilitiesFor(cfg('openai'), id)).toMatchObject({
        tools: true,
        vision: true,
        reasoning: true,
        longContext: 1_000_000,
      });
    }
    expect(capabilitiesFor(cfg('openai'), 'o3')).toMatchObject({ tools: true, reasoning: true });
    expect(capabilitiesFor(cfg('openai'), 'omni-moderation-latest')).toEqual({
      tools: true,
      longContext: 200_000,
    });
  });

  it('covers Bedrock inference profiles from the catalog', () => {
    expect(capabilitiesFor(cfg('bedrock'), 'us.anthropic.claude-sonnet-5-5')).toMatchObject({
      tools: true,
      vision: true,
      longContext: 1_000_000,
    });
  });

  it('lets Llama 3.1+ on Ollama use tools', () => {
    expect(capabilitiesFor(cfg('ollama'), 'llama3.2:3b').tools).toBe(true);
    expect(capabilitiesFor(cfg('ollama'), 'llama3:8b').tools).toBe(false);
  });
});

describe('isTruncatedReply', () => {
  const msg = (response_metadata: Record<string, unknown>) =>
    new AIMessage({ content: 'x', response_metadata });

  it.each([
    ['Anthropic', { stop_reason: 'max_tokens' }],
    ['OpenAI Chat Completions', { finish_reason: 'length' }],
    [
      'OpenAI Responses',
      { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    ],
    ['Bedrock Converse', { stopReason: 'max_tokens' }],
    ['Ollama', { done_reason: 'length' }],
    ['normalized', { normalized_finish_reason: 'length' }],
  ])('detects a cut-off %s reply', (_name, meta) => {
    expect(isTruncatedReply(msg(meta))).toBe(true);
  });

  it.each([
    [{ stop_reason: 'end_turn' }],
    [{ stop_reason: 'tool_use' }],
    [{ stop_reason: 'pause_turn' }],
    [{ status: 'incomplete', incomplete_details: { reason: 'content_filter' } }],
    [{}],
  ])('does not flag %j', (meta) => {
    expect(isTruncatedReply(msg(meta))).toBe(false);
  });
});
