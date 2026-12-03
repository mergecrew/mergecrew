import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { buildChatModel } from '@mergecrew/llm';
import {
  serverToolCalls,
  serverToolSkillName,
  unfinishedServerToolCalls,
  type PendingServerToolUse,
} from '../src/server-tools.js';
import { WEB_SEARCH_USD_PER_REQUEST, webSearchRequests } from '../src/web-search.js';

// A recorded-shape Messages API response (synthetic data only) with two
// web searches (one failed) and two web fetches (one failed).
const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/anthropic-web-tools-response.json', import.meta.url)), 'utf8'),
);

/** Run the fixture through LangChain's Anthropic model, as the agent loop does. */
async function invokeWithFixture(response: unknown): Promise<AIMessage> {
  const model = buildChatModel({ id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] }, 'claude-sonnet-5-5');
  const fake = {
    messages: { create: async () => structuredClone(response) },
    beta: { messages: { create: async () => structuredClone(response) } },
  };
  (model as any).createClient = () => fake;
  return (await model.invoke([new HumanMessage('find the release notes')])) as AIMessage;
}

describe('serverToolCalls on a recorded response', () => {
  it('records each server tool use with its input and outcome', async () => {
    const msg = await invokeWithFixture(FIXTURE);
    // Server tool uses are not client tool calls: the loop's tools node never sees them.
    expect(msg.tool_calls ?? []).toEqual([]);

    const pending = new Map<string, PendingServerToolUse>();
    const calls = serverToolCalls(msg.content, pending);
    expect(pending.size).toBe(0);
    expect(calls.map((c) => [c.id, c.skillName, c.isError])).toEqual([
      ['srvtoolu_fixture_search_1', 'web.search', false],
      ['srvtoolu_fixture_fetch_1', 'web.fetch', false],
      ['srvtoolu_fixture_search_2', 'web.search', true],
      ['srvtoolu_fixture_fetch_2', 'web.fetch', true],
    ]);

    const [search, fetch, searchErr, fetchErr] = calls;
    expect(search!.input).toEqual({ query: 'example widget library 3.0 release notes' });
    expect(search!.output).toEqual({
      output: {
        query: 'example widget library 3.0 release notes',
        resultCount: 2,
        results: [
          {
            url: 'https://example.com/widgets/releases/3.0',
            title: 'Widget Library 3.0 release notes',
            pageAge: 'March 3, 2026',
          },
          { url: 'https://docs.example.org/widgets/migrating', title: 'Migrating to Widget Library 3' },
        ],
        costUsd: WEB_SEARCH_USD_PER_REQUEST,
      },
      brief: '2 results',
    });
    // Encrypted page content is not copied into the record.
    expect(JSON.stringify(search!.output)).not.toContain('encrypted');

    expect(fetch!.input).toEqual({ url: 'https://example.com/widgets/releases/3.0' });
    expect(fetch!.output).toEqual({
      output: {
        url: 'https://example.com/widgets/releases/3.0',
        title: 'Widget Library 3.0 release notes',
        retrievedAt: '2026-12-01T10:00:00Z',
      },
      brief: 'fetched',
    });
    expect(JSON.stringify(fetch!.output)).not.toContain('useWidget');

    expect(searchErr!.output).toEqual({ error: 'max_uses_exceeded', brief: 'error: max_uses_exceeded' });
    expect(fetchErr!.output).toEqual({ error: 'url_not_accessible', brief: 'error: url_not_accessible' });
  });

  it('counts the billed web search requests from usage', async () => {
    const msg = await invokeWithFixture(FIXTURE);
    expect(webSearchRequests(msg)).toBe(1);
  });
});

describe('serverToolCalls across a paused turn', () => {
  it('records a use whose result arrives in the next turn', () => {
    const pending = new Map<string, PendingServerToolUse>();
    const first = serverToolCalls(
      [
        { type: 'text', text: 'Searching.' },
        // A streamed block carries its input as a JSON string.
        { type: 'server_tool_use', id: 'srvtoolu_p1', name: 'web_search', input: '{"query":"example pause query"}' },
      ],
      pending,
    );
    expect(first).toEqual([]);
    expect(pending.size).toBe(1);

    const second = serverToolCalls(
      [
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_p1',
          content: [{ type: 'web_search_result', url: 'https://example.com/a', title: 'A' }],
        },
      ],
      pending,
    );
    expect(second).toHaveLength(1);
    expect(second[0]!.input).toEqual({ query: 'example pause query' });
    expect(second[0]!.output).toMatchObject({ output: { resultCount: 1 }, brief: '1 result' });
    expect(pending.size).toBe(0);
  });

  it('reports uses that never got a result when the step ends', () => {
    const pending = new Map<string, PendingServerToolUse>();
    serverToolCalls([{ type: 'server_tool_use', id: 'srvtoolu_x', name: 'web_search', input: { query: 'q' } }], pending);
    const left = unfinishedServerToolCalls(pending);
    expect(left).toEqual([
      {
        id: 'srvtoolu_x',
        skillName: 'web.search',
        input: { query: 'q' },
        output: { error: 'no_result', brief: 'error: no_result' },
        isError: true,
      },
    ]);
    expect(pending.size).toBe(0);
  });

  it('ignores plain text replies, client tool_use blocks and orphan results', () => {
    const pending = new Map<string, PendingServerToolUse>();
    expect(serverToolCalls('just text', pending)).toEqual([]);
    expect(
      serverToolCalls(
        [
          { type: 'tool_use', id: 'toolu_1', name: 'repo_read_file', input: { path: 'a.ts' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_unknown', content: [] },
        ],
        pending,
      ),
    ).toEqual([]);
    expect(pending.size).toBe(0);
  });

  it('names other server tools under a server. prefix', () => {
    expect(serverToolSkillName('web_search')).toBe('web.search');
    expect(serverToolSkillName('web_fetch')).toBe('web.fetch');
    expect(serverToolSkillName('code_execution')).toBe('server.code_execution');
  });
});
