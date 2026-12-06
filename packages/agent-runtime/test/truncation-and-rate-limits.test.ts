/**
 * Replies cut off at the output token limit are never treated as
 * complete, and rate limits / overloads are recognized from typed SDK
 * error fields (#889).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@mergecrew/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/llm')>();
  return {
    ...actual,
    priceFor: async () => ({
      price: {
        inputPerMillionUsd: 0,
        outputPerMillionUsd: 0,
        cacheReadPerMillionUsd: null,
        cacheWritePerMillionUsd: null,
      },
      source: 'table',
      matchedModelId: 'claude-opus-5-5',
    }),
  };
});

const { buildChatModel } = await import('@mergecrew/llm');
const {
  runAgentStep,
  CONTINUE_TRUNCATED_REPLY,
  MAX_TRUNCATED_REPLIES_IN_A_ROW,
  ASK_FOR_FINAL_ANSWER,
  MAX_EMPTY_FINAL_REPLIES_IN_A_ROW,
} = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const MODEL = 'claude-opus-5-5';

function message(content: unknown[], stop_reason: string) {
  return {
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}

/** Run a Coder step against a scripted sequence of Messages API replies (or errors). */
async function run(replies: Array<unknown | Error>) {
  const model = buildChatModel(
    { id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] },
    MODEL,
  ) as any;
  model.caller.maxRetries = 0;
  const requests: any[] = [];
  model.createClient = () => ({
    messages: {
      create: async (req: unknown) => {
        requests.push(structuredClone(req));
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return structuredClone(next);
      },
    },
  });
  const execute = vi.fn(async () => ({ ok: true }));
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: 'step',
    agent: { kind: 'Coder', skills: ['repo.write_file'], maxStepsPerRun: 6 } as any,
    skills: {
      get: (name: string) => ({
        name,
        description: 'Write a file',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
        },
        sideEffectClass: 'write',
      }),
      execute,
    } as any,
    router: {
      resolve: () => ({ providerId: 'p', modelId: MODEL }),
      recordOutcome: () => {},
      registryHandle: () => ({ get: () => ({ kind: 'anthropic' }), buildModel: () => model }),
    } as any,
    llmProfile: {} as any,
    policy: { checkCall: async () => ({ ok: true }) } as any,
    eventlog: { emit: async () => {} } as any,
    budget: new BudgetTracker(undefined),
    buildSkillContext: () => ({}) as any,
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => ({ tools: true }) as any,
    initialInput: 'write the file',
    onGateRequired: async () => 'approved',
    recordModelTurn: async () => {},
    recordToolCall: async () => {},
  });
  return { outcome, requests, execute };
}

describe('final replies with no text', () => {
  const thinkingOnly = () =>
    message([{ type: 'thinking', thinking: '', signature: 'sig' }], 'end_turn');

  it('drops a thinking-only final reply and asks for the answer', async () => {
    const { outcome, requests } = await run([
      thinkingOnly(),
      message([{ type: 'text', text: 'VERDICT: approve' }], 'end_turn'),
    ]);
    expect(outcome).toMatchObject({ kind: 'completed', output: 'VERDICT: approve' });
    expect(requests).toHaveLength(2);
    const sent = requests[1].messages;
    expect(sent.at(-1).role).toBe('user');
    expect(JSON.stringify(sent.at(-1))).toContain(ASK_FOR_FINAL_ANSWER);
    // The empty reply isn't sent back.
    expect(sent.some((m: any) => m.role === 'assistant')).toBe(false);
  });

  it('ends the step after repeated empty replies instead of looping', async () => {
    const replies = Array.from({ length: MAX_EMPTY_FINAL_REPLIES_IN_A_ROW + 1 }, thinkingOnly);
    const { outcome, requests } = await run(replies);
    expect(outcome).toMatchObject({ kind: 'completed', output: '' });
    expect(requests).toHaveLength(MAX_EMPTY_FINAL_REPLIES_IN_A_ROW + 1);
  });
});

describe('replies cut off at max_tokens', () => {
  it('does not run a tool call from a truncated reply and asks for it again', async () => {
    const { outcome, requests, execute } = await run([
      message(
        [{ type: 'tool_use', id: 'tu_1', name: 'repo_write_file', input: { path: 'a.ts' } }],
        'max_tokens',
      ),
      message([{ type: 'text', text: 'done' }], 'end_turn'),
    ]);
    expect(execute).not.toHaveBeenCalled();
    expect(outcome.kind).toBe('completed');
    expect((outcome as any).output).toBe('done');

    const lastTurn = requests[1].messages.at(-1);
    expect(lastTurn.role).toBe('user');
    const result = lastTurn.content.find((b: any) => b.type === 'tool_result');
    expect(result.tool_use_id).toBe('tu_1');
    expect(JSON.stringify(result.content)).toContain('output token limit');
  });

  it('asks a truncated text reply to continue and joins the pieces', async () => {
    const { outcome, requests } = await run([
      message([{ type: 'text', text: 'Hello, wor' }], 'max_tokens'),
      message([{ type: 'text', text: 'ld!' }], 'end_turn'),
    ]);
    expect(outcome).toMatchObject({ kind: 'completed', output: 'Hello, world!' });
    const lastTurn = requests[1].messages.at(-1);
    expect(JSON.stringify(lastTurn)).toContain(CONTINUE_TRUNCATED_REPLY);
  });

  it('fails with a clear reason when replies keep getting cut off', async () => {
    const replies = Array.from({ length: MAX_TRUNCATED_REPLIES_IN_A_ROW + 1 }, () =>
      message([{ type: 'text', text: 'more' }], 'max_tokens'),
    );
    const { outcome } = await run(replies);
    expect(outcome.kind).toBe('failed');
    expect((outcome as any).reason).toMatch(/max_tokens/);
  });
});

describe('typed rate-limit and overload errors', () => {
  it('pauses on a 429 for as long as retry-after says', async () => {
    const err = Object.assign(new Error('rate limited'), {
      status: 429,
      headers: new Headers({ 'retry-after': '7' }),
      error: { type: 'error', error: { type: 'rate_limit_error' } },
    });
    const { outcome } = await run([err]);
    expect(outcome).toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: 7000,
      reason: 'rate_limited',
    });
  });

  it('pauses on an overload with a default wait when no retry-after is sent', async () => {
    const err = Object.assign(new Error('Overloaded'), {
      status: 529,
      error: { type: 'error', error: { type: 'overloaded_error' } },
    });
    const { outcome } = await run([err]);
    expect(outcome).toMatchObject({ kind: 'rate_limited', reason: 'overloaded' });
    expect((outcome as any).retryAfterMs).toBeGreaterThan(0);
  });

  it('fails, not pauses, on an error whose message only mentions rate limits', async () => {
    const { outcome } = await run([
      Object.assign(new Error('tool said: rate limit 429'), { status: 400 }),
    ]);
    expect(outcome.kind).toBe('failed');
  });

  it('fails, not pauses, when the provider is out of quota on a 429 (OpenAI insufficient_quota)', async () => {
    const err = Object.assign(new Error('429 You exceeded your current quota'), {
      status: 429,
      code: 'insufficient_quota',
      type: 'insufficient_quota',
    });
    const { outcome } = await run([err]);
    expect(outcome.kind).toBe('failed');
    expect((outcome as any).reason).toMatch(
      /^provider_out_of_credit: anthropic insufficient_quota \(HTTP 429\)/,
    );
  });

  it('fails, not pauses, on a billing error (HTTP 402)', async () => {
    const err = Object.assign(new Error('402 billing'), {
      status: 402,
      error: { type: 'error', error: { type: 'billing_error' } },
    });
    const { outcome } = await run([err]);
    expect(outcome.kind).toBe('failed');
    expect((outcome as any).reason).toMatch(/^provider_out_of_credit: /);
  });
});
