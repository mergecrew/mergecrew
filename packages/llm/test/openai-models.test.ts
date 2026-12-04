/**
 * Request shape per OpenAI model family (#881). Reasoning models (GPT-5,
 * GPT-6, o-series) reject non-default sampling params, count reasoning
 * toward the output limit, and GPT-6 supports function calling only on
 * the Responses API. Older chat models keep the Chat Completions shape.
 */
import { describe, expect, it } from 'vitest';
import { HumanMessage, ToolMessage } from '@langchain/core/messages';
import { buildChatModel, isOpenAIReasoningModel } from '../src/index.js';

const openai = { id: 'o', kind: 'openai' as const, apiKey: 'sk-test', models: [] };

describe('isOpenAIReasoningModel', () => {
  it.each([
    ['gpt-6.2-astra', true],
    ['gpt-6.2-sol', true],
    ['gpt-6.1-terra', true],
    ['gpt-6-luna', true],
    ['gpt-5', true],
    ['gpt-5-mini', true],
    ['o3', true],
    ['o4-mini', true],
    ['gpt-5.2-chat-latest', false],
    ['gpt-4o', false],
    ['gpt-4o-mini', false],
    ['gpt-4.1', false],
    ['omni-moderation-latest', false],
  ])('%s → %s', (id, expected) => {
    expect(isOpenAIReasoningModel(id)).toBe(expected);
  });
});

/**
 * Capture the HTTP requests a model sends, answering with `body`. The
 * fetch goes into the constructor fields too, because `bindTools` builds
 * a fresh ChatOpenAI from them.
 */
function captureRequests(model: any, body: unknown) {
  const requests: Array<{ url: string; body: any }> = [];
  const fetch = async (url: string, init: { body: string }) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  model.fields = { ...model.fields, configuration: { ...model.fields?.configuration, fetch } };
  for (const target of [model.responses, model.completions]) {
    target.clientConfig = { ...target.clientConfig, fetch };
    target.client = undefined;
  }
  return requests;
}

const RESPONSES_REPLY = {
  id: 'resp_1',
  object: 'response',
  created_at: 0,
  status: 'completed',
  model: 'gpt-6.2-astra',
  output: [
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'pong', annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 5,
    output_tokens: 2,
    total_tokens: 7,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  },
};

const CHAT_REPLY = {
  id: 'chatcmpl_1',
  object: 'chat.completion',
  created: 0,
  model: 'gpt-4o',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'pong' } }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

const TOOL = {
  type: 'function' as const,
  function: {
    name: 'repo_read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
};

describe('buildChatModel request shape for OpenAI', () => {
  it('sends GPT-6 to the Responses API with tools, no temperature and max_output_tokens', async () => {
    const m = buildChatModel(openai, 'gpt-6.2-astra', { temperature: 0, maxTokens: 16 }) as any;
    const requests = captureRequests(m, RESPONSES_REPLY);
    const res = await m.bindTools([TOOL]).invoke([new HumanMessage('ping')]);

    expect(res.content).toEqual(expect.anything());
    expect(requests).toHaveLength(1);
    const { url, body } = requests[0]!;
    expect(url).toMatch(/\/responses$/);
    expect(body.model).toBe('gpt-6.2-astra');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
    // Reasoning tokens count toward this limit: never the caller's tiny value.
    expect(body.max_output_tokens).toBe(16_000);
    // Responses are stored by default: never keep them on OpenAI's side.
    expect(body.store).toBe(false);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.tools).toEqual([expect.objectContaining({ type: 'function', name: 'repo_read_file' })]);
  });

  it('treats the small GPT-6 and GPT-5 models the same way', () => {
    for (const id of ['gpt-6-luna', 'gpt-5-mini']) {
      const p = (buildChatModel(openai, id, { temperature: 0.2, maxTokens: 64_000 }) as any).invocationParams({});
      expect(p.temperature).toBeUndefined();
      expect(p.max_output_tokens).toBe(64_000);
      expect(p.store).toBe(false);
    }
  });

  it('keeps temperature and max_tokens on Chat Completions for non-reasoning models', async () => {
    const m = buildChatModel(openai, 'gpt-4o', { temperature: 0 }) as any;
    const requests = captureRequests(m, CHAT_REPLY);
    await m.invoke([new HumanMessage('ping')]);

    const { url, body } = requests[0]!;
    expect(url).toMatch(/\/chat\/completions$/);
    expect(body.temperature).toBe(0);
    expect(body.max_tokens).toBe(4096);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});

/**
 * `store: false` keeps nothing on OpenAI's side, so a tool loop can't
 * chain turns with `previous_response_id`. Instead each request replays
 * the earlier output items, encrypted reasoning included, as OpenAI's
 * reasoning guide describes for stateless use.
 */
describe('stateless multi-turn tool loop on a reasoning model', () => {
  const TURN_1_REPLY = {
    ...RESPONSES_REPLY,
    id: 'resp_turn1',
    output: [
      {
        type: 'reasoning',
        id: 'rs_turn1',
        summary: [],
        encrypted_content: 'enc-reasoning-turn-1',
      },
      {
        type: 'function_call',
        id: 'fc_turn1',
        call_id: 'call_1',
        name: 'repo_read_file',
        arguments: '{"path":"README.md"}',
        status: 'completed',
      },
    ],
  };

  it("sends turn 1's reasoning item back in turn 2's input, with the call and its output", async () => {
    const m = buildChatModel(openai, 'gpt-6.2-sol') as any;
    const requests = captureRequests(m, TURN_1_REPLY);
    const bound = m.bindTools([TOOL]);

    const human = new HumanMessage('read the readme');
    const turn1 = await bound.invoke([human]);
    expect(turn1.tool_calls).toEqual([expect.objectContaining({ id: 'call_1', name: 'repo_read_file' })]);

    await bound.invoke([human, turn1, new ToolMessage({ tool_call_id: 'call_1', content: '# Hello' })]);

    expect(requests).toHaveLength(2);
    for (const { body } of requests) {
      expect(body.store).toBe(false);
      expect(body.include).toEqual(['reasoning.encrypted_content']);
      expect(body).not.toHaveProperty('previous_response_id');
    }
    const input = requests[1]!.body.input as any[];
    const types = input.map((i) => i.type ?? i.role);
    // Order matters: reasoning, then the call it led to, then the call's output.
    expect(types.indexOf('reasoning')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('reasoning')).toBeLessThan(types.indexOf('function_call'));
    expect(types.indexOf('function_call')).toBeLessThan(types.indexOf('function_call_output'));
    expect(input.find((i) => i.type === 'reasoning')).toMatchObject({
      id: 'rs_turn1',
      encrypted_content: 'enc-reasoning-turn-1',
    });
    expect(input.find((i) => i.type === 'function_call')).toMatchObject({ call_id: 'call_1', name: 'repo_read_file' });
    expect(input.find((i) => i.type === 'function_call_output')).toMatchObject({ call_id: 'call_1', output: '# Hello' });
  });
});
