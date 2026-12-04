/**
 * The agent loop records Anthropic server tool calls (web search / web
 * fetch) as tool calls: one ToolCall record and one AGENT_TOOL_CALL event
 * each, numbered in the same sequence as client skill calls, and the
 * turn's cost includes the billed web searches.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@mergecrew/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/llm')>();
  // A zero token price: the turn's cost is only the web searches.
  return {
    ...actual,
    priceFor: async () => ({
      price: { inputPerMillionUsd: 0, outputPerMillionUsd: 0, cacheReadPerMillionUsd: null, cacheWritePerMillionUsd: null },
      source: 'table',
      matchedModelId: 'claude-sonnet-5-5',
    }),
  };
});

const { buildChatModel } = await import('@mergecrew/llm');
const { runAgentStep } = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');
const { WEB_SEARCH_USD_PER_REQUEST } = await import('../src/web-search.js');

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/anthropic-web-tools-response.json', import.meta.url)), 'utf8'),
);

describe('runAgentStep with server tools', () => {
  it('records each web search / fetch as a tool call and event', async () => {
    const model = buildChatModel({ id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] }, 'claude-sonnet-5-5');
    const requests: any[] = [];
    (model as any).createClient = () => ({
      messages: {
        create: async (req: unknown) => {
          requests.push(req);
          return structuredClone(FIXTURE);
        },
      },
    });

    const toolCalls: any[] = [];
    const events: any[] = [];
    const turns: any[] = [];
    const outcome = await runAgentStep({
      organizationId: 'org',
      projectId: 'proj',
      runId: 'run',
      workflowRunId: 'wfr',
      agentStepId: 'step',
      agent: { kind: 'Planner', skills: ['web.search'] } as any,
      skills: { get: () => undefined } as any,
      router: {
        resolve: () => ({ providerId: 'p', modelId: 'claude-sonnet-5-5' }),
        recordOutcome: () => {},
        registryHandle: () => ({ get: () => ({ kind: 'anthropic' }), buildModel: () => model }),
      } as any,
      llmProfile: {} as any,
      policy: {} as any,
      eventlog: { emit: async (e: unknown) => void events.push(e) } as any,
      budget: new BudgetTracker(undefined),
      buildSkillContext: () => ({}) as any,
      abortSignal: new AbortController().signal,
      capabilityFromAgent: () => 'general' as any,
      initialInput: 'find the release notes',
      onGateRequired: async () => 'approved',
      recordModelTurn: async (t) => void turns.push(t),
      recordToolCall: async (c) => void toolCalls.push(c),
    });

    expect(outcome.kind).toBe('completed');
    // The web search tool was offered as a server tool.
    expect(requests[0].tools).toContainEqual(expect.objectContaining({ type: 'web_search_20250305', name: 'web_search' }));

    expect(toolCalls.map((c) => [c.sequence, c.skillName, c.isError, c.sideEffectClass])).toEqual([
      [1, 'web.search', false, 'read'],
      [2, 'web.fetch', false, 'read'],
      [3, 'web.search', true, 'read'],
      [4, 'web.fetch', true, 'read'],
    ]);
    expect(toolCalls[0].input).toEqual({ query: 'example widget library 3.0 release notes' });
    expect(toolCalls[0].output.output.results).toHaveLength(2);
    expect(toolCalls[2].output.error).toBe('max_uses_exceeded');

    const toolEvents = events.filter((e) => e.type === 'AGENT_TOOL_CALL');
    expect(toolEvents.map((e) => e.payload)).toEqual([
      { name: 'web.search', brief: '2 results', isError: false, server: true },
      { name: 'web.fetch', brief: 'fetched', isError: false, server: true },
      { name: 'web.search', brief: 'error: max_uses_exceeded', isError: true, server: true },
      { name: 'web.fetch', brief: 'error: url_not_accessible', isError: true, server: true },
    ]);
    expect(toolEvents.every((e) => e.agentStepId === 'step' && e.dailyRunId === 'run')).toBe(true);

    // One billed search on the turn; web fetch is not billed beyond tokens.
    expect(turns).toHaveLength(1);
    expect(turns[0].usdEstimate).toBeCloseTo(WEB_SEARCH_USD_PER_REQUEST);
  });

  it('stops before the model call when beforeModelCall returns a reason (org spend limit)', async () => {
    const create = vi.fn(async () => structuredClone(FIXTURE));
    const model = buildChatModel({ id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] }, 'claude-sonnet-5-5');
    (model as any).createClient = () => ({ messages: { create } });
    const turns: any[] = [];
    const outcome = await runAgentStep({
      organizationId: 'org',
      projectId: 'proj',
      runId: 'run',
      workflowRunId: 'wfr',
      agentStepId: 'step',
      agent: { kind: 'Planner', skills: [] } as any,
      skills: { get: () => undefined } as any,
      router: {
        resolve: () => ({ providerId: 'p', modelId: 'claude-sonnet-5-5' }),
        recordOutcome: () => {},
        registryHandle: () => ({ get: () => ({ kind: 'anthropic' }), buildModel: () => model }),
      } as any,
      llmProfile: {} as any,
      policy: {} as any,
      eventlog: { emit: async () => {} } as any,
      budget: new BudgetTracker(undefined),
      buildSkillContext: () => ({}) as any,
      abortSignal: new AbortController().signal,
      capabilityFromAgent: () => 'general' as any,
      initialInput: 'plan',
      onGateRequired: async () => 'approved',
      beforeModelCall: async () => 'org_spend_limit_reached: monthly spend limit reached',
      recordModelTurn: async (t) => void turns.push(t),
      recordToolCall: async () => {},
    });
    expect(outcome).toMatchObject({
      kind: 'budget_exhausted',
      reason: 'org_spend_limit_reached: monthly spend limit reached',
    });
    expect(create).not.toHaveBeenCalled();
    expect(turns).toHaveLength(0);
  });
});
