import { describe, expect, it } from 'vitest';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { buildChatModel, chat, isAdaptiveThinkingClaude } from '../src/index.js';

describe('isAdaptiveThinkingClaude', () => {
  it.each([
    ['claude-sonnet-5-5', true],
    ['claude-haiku-5-5', true],
    ['claude-opus-5', true],
    ['claude-fable-5-1', true],
    ['claude-opus-4-7', true],
    ['global.anthropic.claude-sonnet-5-5', true],
    ['anthropic.claude-haiku-5-5', true],
    ['claude-sonnet-4-6', false],
    ['claude-haiku-4-5-20251001', false],
    ['claude-sonnet-4-20250514', false],
    ['claude-3-5-sonnet-20241022', false],
    ['anthropic.claude-3-5-haiku-20241022-v1:0', false],
    ['claude-sonnet-4-5@20250929', false],
    ['gpt-4o', false],
  ])('%s → %s', (id, expected) => {
    expect(isAdaptiveThinkingClaude(id)).toBe(expected);
  });
});

describe('buildChatModel request shape for Claude', () => {
  const anthropic = { id: 'a', kind: 'anthropic' as const, apiKey: 'sk-test', models: [] };

  it('sends adaptive thinking and no temperature to Claude 5.x', () => {
    const m = buildChatModel(anthropic, 'claude-sonnet-5-5', { temperature: 0, maxTokens: 16 }) as any;
    const p = m.invocationParams({});
    expect(p.thinking).toEqual({ type: 'adaptive' });
    expect(p.temperature).toBeUndefined();
    expect(p.top_k).toBeUndefined();
    expect(p.top_p).toBeUndefined();
    expect(p.max_tokens).toBe(16_000);
  });

  it('keeps temperature and no thinking for older Claude models', () => {
    const m = buildChatModel(anthropic, 'claude-sonnet-4-6', { temperature: 0 }) as any;
    const p = m.invocationParams({});
    // LangChain sends `{ type: 'disabled' }` or (1.6+) leaves thinking out.
    expect(p.thinking?.type ?? 'disabled').toBe('disabled');
    expect(p.temperature).toBe(0);
    // Default: the model's output limit, capped for a non-streaming call.
    expect(p.max_tokens).toBe(21_000);
  });

  it('drops temperature on Bedrock Claude 5.x inference profiles', () => {
    const m = buildChatModel(
      {
        id: 'b',
        kind: 'bedrock',
        models: [],
        awsRegion: 'us-east-1',
        awsCredentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'x' },
      },
      'global.anthropic.claude-haiku-5-5',
      { temperature: 0.2 },
    ) as any;
    expect(m.temperature).toBeUndefined();
    expect(m.maxTokens).toBe(21_000);
  });
});

describe('chat() with thinking blocks', () => {
  it('returns only the text blocks', async () => {
    const reply = new AIMessage({
      content: [
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'text', text: 'pong' },
      ] as any,
    });
    const r = await chat({
      model: { invoke: async () => reply } as any,
      providerId: 'a',
      modelId: 'claude-haiku-5-5',
      messages: [new HumanMessage('ping')],
    });
    expect(r.content).toBe('pong');
  });
});
