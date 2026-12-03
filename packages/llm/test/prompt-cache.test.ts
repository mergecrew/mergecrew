import { describe, expect, it } from 'vitest';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import {
  applyPromptCaching,
  buildChatModel,
  countCacheBreakpoints,
  estimateUsd,
  extractUsage,
  PromptCachingChatAnthropic,
  promptTokens,
  type PriceRow,
} from '../src/index.js';

const EPH = { type: 'ephemeral' };

describe('applyPromptCaching()', () => {
  it('marks the system prompt and the newest message, and nothing else', () => {
    const req = {
      model: 'claude-sonnet-5-5',
      system: 'You are the coder.',
      tools: [{ name: 'repo_read_file', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'Fix the bug.' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: 'sig-1' },
            { type: 'tool_use', id: 't1', name: 'repo_read_file', input: { path: 'a.ts' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }],
        },
      ],
    };
    const out = applyPromptCaching(req);

    expect(out.system).toEqual([{ type: 'text', text: 'You are the coder.', cache_control: EPH }]);
    expect(out.tools).toBe(req.tools);
    expect(out.messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'file body', cache_control: EPH },
    ]);
    // Earlier turns go out untouched (same object), so the prefix is stable.
    expect(out.messages[0]).toBe(req.messages[0]);
    expect(out.messages[1]).toBe(req.messages[1]);
    expect(countCacheBreakpoints(out)).toBe(2);
    // The input request is not mutated.
    expect(req.system).toBe('You are the coder.');
    expect((req.messages[2]!.content as any[])[0].cache_control).toBeUndefined();
  });

  it('walks back past thinking blocks to a cacheable block', () => {
    const out = applyPromptCaching({
      system: [{ type: 'text', text: 's' }],
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'searching' },
            { type: 'thinking', thinking: '', signature: 'sig' },
          ],
        },
      ],
    });
    expect(out.messages[1]!.content).toEqual([
      { type: 'text', text: 'searching', cache_control: EPH },
      { type: 'thinking', thinking: '', signature: 'sig' },
    ]);
  });

  it('turns a string message into a marked text block', () => {
    const out = applyPromptCaching({ system: 's', messages: [{ role: 'user', content: 'hello' }] });
    expect(out.messages[0]!.content).toEqual([{ type: 'text', text: 'hello', cache_control: EPH }]);
  });

  it('marks the last tool when there is no system prompt', () => {
    const out = applyPromptCaching({
      tools: [{ name: 'a' }, { name: 'b' }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(out.tools).toEqual([{ name: 'a' }, { name: 'b', cache_control: EPH }]);
    expect(countCacheBreakpoints(out)).toBe(2);
  });

  it('keeps caller markers and never exceeds four breakpoints', () => {
    const marked = (text: string) => ({ type: 'text', text, cache_control: EPH });
    const req = {
      system: [marked('a'), marked('b')],
      tools: [{ name: 't', cache_control: EPH }],
      messages: [
        { role: 'user', content: [marked('c')] },
        { role: 'assistant', content: [{ type: 'text', text: 'd' }] },
        { role: 'user', content: [{ type: 'text', text: 'e' }] },
      ],
    };
    const out = applyPromptCaching(req);
    expect(countCacheBreakpoints(out)).toBe(4);
    expect(out).toEqual(req);
  });

  it('leaves the conversation to top-level automatic caching when the caller set it', () => {
    const out = applyPromptCaching({
      cache_control: EPH,
      system: 's',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(out.messages[0]!.content).toBe('hi');
    expect(countCacheBreakpoints(out)).toBe(2);
  });
});

/**
 * Drive the real ChatAnthropic request path (LangChain message conversion,
 * tool formatting, adaptive thinking) through a fake Anthropic client and
 * capture what would go on the wire.
 */
function captureClient(responses: any[]) {
  const requests: any[] = [];
  const client = {
    messages: {
      create: async (body: any) => {
        requests.push(structuredClone(body));
        const next = responses.shift();
        if (!next) throw new Error('no fake response left');
        return next;
      },
    },
  };
  return { client, requests };
}

const anthropicCfg = { id: 'p', kind: 'anthropic' as const, apiKey: 'sk-test', models: [] };
const tool = {
  type: 'function' as const,
  function: {
    name: 'repo_read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
};

function stripCacheControl(v: any): any {
  if (Array.isArray(v)) return v.map(stripCacheControl);
  if (v && typeof v === 'object') {
    const { cache_control: _cc, ...rest } = v;
    return Object.fromEntries(Object.entries(rest).map(([k, x]) => [k, stripCacheControl(x)]));
  }
  return v;
}

/** A content array as the API would send it, normalised to blocks. */
function asBlocks(content: any): any[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

describe('PromptCachingChatAnthropic in a tool loop', () => {
  const turn1Response = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    stop_reason: 'tool_use',
    stop_sequence: null,
    content: [
      { type: 'thinking', thinking: '', signature: 'EqQBCkYIBxgCKkD-opaque-signature' },
      { type: 'text', text: 'Reading the file.' },
      { type: 'tool_use', id: 'toolu_1', name: 'repo_read_file', input: { path: 'src/a.ts' } },
    ],
    usage: {
      input_tokens: 40,
      output_tokens: 90,
      cache_creation_input_tokens: 3000,
      cache_read_input_tokens: 0,
    },
  };
  const turn2Response = {
    id: 'msg_2',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    stop_reason: 'end_turn',
    stop_sequence: null,
    content: [{ type: 'text', text: 'Done.' }],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 3000,
    },
  };

  async function runTwoTurns(promptCaching: boolean) {
    const { client, requests } = captureClient([
      structuredClone(turn1Response),
      structuredClone(turn2Response),
    ]);
    const build = () => {
      const m = buildChatModel(anthropicCfg, 'claude-sonnet-5-5', { promptCaching }) as any;
      m.createClient = () => client;
      return m.bindTools([tool]);
    };
    const messages: BaseMessage[] = [
      new SystemMessage('You are the coder. '.repeat(50)),
      new HumanMessage('Fix it.'),
    ];
    // The loop builds a fresh model each turn; do the same.
    const ai = (await build().invoke(messages)) as AIMessage;
    messages.push(ai, new ToolMessage({ tool_call_id: 'toolu_1', content: 'export const a = 1;' }));
    const ai2 = (await build().invoke(messages)) as AIMessage;
    return { requests, ai, ai2 };
  }

  it('builds a PromptCachingChatAnthropic only when asked', () => {
    expect(
      buildChatModel(anthropicCfg, 'claude-sonnet-5-5', { promptCaching: true }),
    ).toBeInstanceOf(PromptCachingChatAnthropic);
    expect(buildChatModel(anthropicCfg, 'claude-sonnet-5-5')).not.toBeInstanceOf(
      PromptCachingChatAnthropic,
    );
    expect(
      buildChatModel(anthropicCfg, 'claude-sonnet-4-6', { promptCaching: true }),
    ).toBeInstanceOf(PromptCachingChatAnthropic);
  });

  it('puts cache_control on the system prompt and the newest message every turn', async () => {
    const { requests } = await runTwoTurns(true);
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.thinking).toEqual({ type: 'adaptive' });
      expect(req.system.at(-1).cache_control).toEqual(EPH);
      const last = req.messages.at(-1);
      expect(asBlocks(last.content).at(-1).cache_control).toEqual(EPH);
      expect(countCacheBreakpoints(req)).toBe(2);
    }
    // Turn 2's moving breakpoint sits on the tool result.
    const lastBlock = requests[1].messages.at(-1).content.at(-1);
    expect(lastBlock.type).toBe('tool_result');
    expect(lastBlock.tool_use_id).toBe('toolu_1');
  });

  it('replays the thinking and tool_use blocks unchanged so the prefix is byte-identical', async () => {
    const { requests } = await runTwoTurns(true);
    const [r1, r2] = requests.map(stripCacheControl);

    // tools + system: identical between turns.
    expect(JSON.stringify(r2.tools)).toBe(JSON.stringify(r1.tools));
    expect(JSON.stringify(r2.system)).toBe(JSON.stringify(r1.system));
    expect(r2.thinking).toEqual(r1.thinking);
    expect(r2.max_tokens).toBe(r1.max_tokens);

    // Turn 1's messages are a prefix of turn 2's.
    const r1Msgs = r1.messages.map((m: any) => ({ ...m, content: asBlocks(m.content) }));
    const r2Prefix = r2.messages
      .slice(0, r1.messages.length)
      .map((m: any) => ({ ...m, content: asBlocks(m.content) }));
    expect(JSON.stringify(r2Prefix)).toBe(JSON.stringify(r1Msgs));

    // The assistant turn goes back exactly as the API returned it.
    const assistant = r2.messages[1];
    expect(assistant.role).toBe('assistant');
    expect(assistant.content).toEqual(turn1Response.content);
  });

  it('sends no cache_control without promptCaching', async () => {
    const { requests } = await runTwoTurns(false);
    for (const req of requests) expect(countCacheBreakpoints(req)).toBe(0);
  });

  it('reports cache tokens separately from uncached input', async () => {
    const { ai, ai2 } = await runTwoTurns(true);
    expect(extractUsage(ai)).toMatchObject({
      inputTokens: 40,
      cacheWriteTokens: 3000,
      cacheReadTokens: 0,
      outputTokens: 90,
    });
    const u2 = extractUsage(ai2);
    expect(u2).toMatchObject({
      inputTokens: 10,
      cacheWriteTokens: 200,
      cacheReadTokens: 3000,
      outputTokens: 5,
    });
    expect(promptTokens(u2)).toBe(3210);
  });
});

describe('estimateUsd() with cache tokens', () => {
  // claude-sonnet-5-5: $2 in, $10 out, $0.20 cache read (0.1x), $2.50 5-minute cache write (1.25x).
  const sonnet: PriceRow = {
    inputPerMillionUsd: 2,
    outputPerMillionUsd: 10,
    cacheReadPerMillionUsd: 0.2,
    cacheWritePerMillionUsd: 2.5,
  };

  it('prices each input bucket once at its own rate', () => {
    const usd = estimateUsd(sonnet, {
      inputTokens: 1_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 2_000,
      outputTokens: 500,
      totalTokens: 53_500,
    });
    // 1k * $2 + 50k * $0.20 + 2k * $2.50 + 500 * $10, per million
    expect(usd).toBeCloseTo(0.002 + 0.01 + 0.005 + 0.005, 10);
  });

  it('a cached turn costs a fraction of the same turn uncached', () => {
    const uncached = estimateUsd(sonnet, {
      inputTokens: 53_000,
      outputTokens: 500,
      totalTokens: 53_500,
    });
    const cached = estimateUsd(sonnet, {
      inputTokens: 1_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 2_000,
      outputTokens: 500,
      totalTokens: 53_500,
    });
    expect(uncached).toBeCloseTo(0.111, 10);
    expect(cached / uncached).toBeLessThan(0.2);
  });

  it('end to end: LangChain usage_metadata → Usage → USD does not double-count cache tokens', () => {
    const msg = new AIMessage({ content: 'x' });
    // What @langchain/anthropic builds from usage {input 1000, cache_read 50000, cache_creation 2000}.
    (msg as any).usage_metadata = {
      input_tokens: 53_000,
      output_tokens: 500,
      total_tokens: 53_500,
      input_token_details: { cache_read: 50_000, cache_creation: 2_000 },
    };
    expect(estimateUsd(sonnet, extractUsage(msg))).toBeCloseTo(0.022, 10);
  });

  it('charges cache tokens at the input rate when the price row has no cache rate', () => {
    const noCache: PriceRow = {
      ...sonnet,
      cacheReadPerMillionUsd: null,
      cacheWritePerMillionUsd: null,
    };
    const usd = estimateUsd(noCache, {
      inputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 2_000_000,
    });
    expect(usd).toBeCloseTo(4, 10);
  });
});
