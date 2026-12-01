import { describe, expect, it } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { buildChatModel } from '@mergecrew/llm';
import {
  DEFAULT_WEB_SEARCH_MAX_USES,
  anthropicWebSearchTool,
  isPauseTurn,
  webSearchBinding,
  webSearchRequests,
} from '../src/web-search.js';

describe('webSearchBinding', () => {
  it('is null without a web.search skill', () => {
    expect(webSearchBinding(['repo.read_file', { name: 'web.fetch_url' }])).toBeNull();
  });

  it('defaults maxUses and honours a valid config, capped at 20', () => {
    expect(webSearchBinding(['web.search'])).toEqual({ maxUses: DEFAULT_WEB_SEARCH_MAX_USES });
    expect(webSearchBinding([{ name: 'web.search', config: { maxUses: 10 } }])).toEqual({ maxUses: 10 });
    expect(webSearchBinding([{ name: 'web.search', config: { maxUses: 500 } }])).toEqual({ maxUses: 20 });
    expect(webSearchBinding([{ name: 'web.search', config: { maxUses: 'lots' } }])).toEqual({
      maxUses: DEFAULT_WEB_SEARCH_MAX_USES,
    });
  });
});

describe('anthropicWebSearchTool', () => {
  it.each([
    ['claude-sonnet-5-5', 'web_search_20260209'],
    ['claude-opus-4-6', 'web_search_20260209'],
    ['claude-haiku-5-5', 'web_search_20250305'],
    ['claude-sonnet-4-5', 'web_search_20250305'],
  ])('%s uses %s', (model, type) => {
    expect(anthropicWebSearchTool(model, 3)).toEqual({ type, name: 'web_search', max_uses: 3 });
  });

  it('reaches the Anthropic request as a server tool', () => {
    const model = buildChatModel({ id: 'a', kind: 'anthropic', apiKey: 'sk-test', models: [] }, 'claude-sonnet-5-5');
    const bound = model.bindTools!([anthropicWebSearchTool('claude-sonnet-5-5', 3)]) as any;
    const params = (model as any).invocationParams(bound.config);
    expect(params.tools).toContainEqual({ type: 'web_search_20260209', name: 'web_search', max_uses: 3 });
  });
});

describe('turn metadata', () => {
  it('counts web search requests from the usage block', () => {
    const msg = new AIMessage({
      content: 'x',
      response_metadata: { usage: { server_tool_use: { web_search_requests: 4 } } },
    });
    expect(webSearchRequests(msg)).toBe(4);
    expect(webSearchRequests(new AIMessage({ content: 'x' }))).toBe(0);
  });

  it('detects pause_turn', () => {
    expect(isPauseTurn(new AIMessage({ content: '', response_metadata: { stop_reason: 'pause_turn' } }))).toBe(true);
    expect(isPauseTurn(new AIMessage({ content: '', response_metadata: { stop_reason: 'end_turn' } }))).toBe(false);
    expect(isPauseTurn(undefined)).toBe(false);
  });
});
