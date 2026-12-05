/**
 * Clearing of old tool results in the loop. Claude models ask the API to
 * clear them (context editing) and send the full history; other models
 * get stubs for old reads client-side. Either way the transcript and tool
 * call records keep every output in full.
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
const { runAgentStep } = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const MODEL = 'claude-opus-5-5';
const READS = 10;
// ~1000 tokens per file.
const fileBody = (i: number) => `// file ${i}\n` + 'x'.repeat(4000);

function reply(content: unknown[], stop_reason: string, inputTokens: number) {
  return {
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: 20 },
  };
}

/** Server-side clears the fake API reports, by turn (cumulative, like the API). */
function appliedEdits(turn: number) {
  const cleared = turn >= 8 ? 5 : turn >= 6 ? 3 : 0;
  return cleared
    ? {
        context_management: {
          applied_edits: [
            {
              type: 'clear_tool_uses_20250919',
              cleared_tool_uses: cleared,
              cleared_input_tokens: cleared * 1000,
            },
          ],
        },
      }
    : {};
}

/**
 * Run a Coder step of READS file reads. `providerKind` picks the path: a
 * Claude provider gets server-side context editing, any other kind the
 * client-side trim. The model is always the Anthropic adapter with a fake
 * client, so the test sees exactly what goes on the wire.
 */
async function run(contextTrim: unknown, providerKind = 'ollama') {
  const requests: any[] = [];
  const beta: boolean[] = [];
  let turn = 0;
  const create = (isBeta: boolean) => async (req: any) => {
    requests.push(structuredClone(req));
    beta.push(isBeta);
    // Report the prompt size the way the API would (~chars / 4).
    const size = Math.ceil(JSON.stringify(req.messages).length / 4);
    const i = turn++;
    const edits = req.context_management ? appliedEdits(i) : {};
    if (i < READS) {
      return {
        ...reply(
          [
            { type: 'thinking', thinking: `look at file ${i}`, signature: `sig${i}` },
            {
              type: 'tool_use',
              id: `tu_${i}`,
              name: 'repo_read_file',
              input: { path: `src/f${i}.ts` },
            },
          ],
          'tool_use',
          size,
        ),
        ...edits,
      };
    }
    return { ...reply([{ type: 'text', text: 'done' }], 'end_turn', size), ...edits };
  };
  const buildModel = (_p: string, modelId: string, opts: any) => {
    const model = buildChatModel(
      { id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] },
      modelId,
      opts,
    ) as any;
    model.caller.maxRetries = 0;
    model.createClient = () => ({
      messages: { create: create(false) },
      beta: { messages: { create: create(true) } },
    });
    return model;
  };
  const recorded: any[] = [];
  const events: any[] = [];
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: 'step',
    agent: {
      kind: 'Coder',
      skills: ['repo.read_file', 'repo.write_file'],
      maxStepsPerRun: 20,
      contextTrim,
    } as any,
    skills: {
      get: (name: string) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        sideEffectClass: name === 'repo.read_file' ? 'read' : 'write_workspace',
      }),
      execute: async (_name: string, input: any) => ({
        output: { content: fileBody(Number(String(input.path).match(/\d+/)![0])) },
        brief: input.path,
      }),
    } as any,
    router: {
      resolve: () => ({ providerId: 'p', modelId: MODEL }),
      recordOutcome: () => {},
      registryHandle: () => ({ get: () => ({ kind: providerKind }), buildModel }),
    } as any,
    llmProfile: {} as any,
    policy: { checkCall: async () => ({ ok: true }) } as any,
    eventlog: { emit: async (e: any) => void events.push(e) } as any,
    budget: new BudgetTracker(undefined),
    buildSkillContext: () => ({}) as any,
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => ({ tools: true }) as any,
    initialInput: 'read the files',
    onGateRequired: async () => 'approved',
    recordModelTurn: async () => {},
    recordToolCall: async (c: any) => void recorded.push(c),
  });
  return { outcome, requests, beta, recorded, events };
}

const toolResults = (req: any) =>
  req.messages.flatMap((m: any) =>
    Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'tool_result') : [],
  );
const resultText = (b: any) =>
  typeof b.content === 'string' ? b.content : JSON.stringify(b.content);

describe('client-side trimming (non-Claude providers)', () => {
  it('sends stubs for old reads but keeps full outputs in the transcript', async () => {
    const { outcome, requests, recorded, events } = await run({
      trigger: 6000,
      keep: 2,
      clearAtLeast: 2000,
    });
    expect(outcome.kind).toBe('completed');

    const last = requests.at(-1);
    const sent = toolResults(last);
    expect(sent).toHaveLength(READS);
    const stubbed = sent.map((b: any) => resultText(b).includes('cleared to save context'));
    expect(stubbed[0]).toBe(true);
    expect(stubbed.slice(-2)).toEqual([false, false]);
    expect(resultText(sent[0])).toContain('repo.read_file(src/f0.ts)');

    // Every tool_use in the request still has its tool_result.
    const uses = last.messages.flatMap((m: any) =>
      Array.isArray(m.content)
        ? m.content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.id)
        : [],
    );
    expect(sent.map((b: any) => b.tool_use_id)).toEqual(uses);

    // On the call that first clears, assistant turns after the first
    // cleared result go without their reasoning.
    const trimmedReq = requests.find((r) =>
      toolResults(r).some((b: any) => resultText(b).includes('cleared')),
    );
    const thinks = trimmedReq.messages
      .filter((m: any) => m.role === 'assistant')
      .map((m: any) => m.content.some((b: any) => b.type === 'thinking'));
    expect(thinks[0]).toBe(true);
    expect(thinks.slice(1).every((t: boolean) => !t)).toBe(true);
    // Turns produced after the clear keep theirs.
    expect(last.messages.filter((m: any) => m.role === 'assistant').at(-1).content[0].type).toBe(
      'thinking',
    );

    // The transcript and tool call records hold every output in full.
    const transcriptTools = (outcome.transcript as any[]).filter((m) => m.type === 'tool');
    expect(transcriptTools).toHaveLength(READS);
    transcriptTools.forEach((m, i) => expect(m.content).toContain(`// file ${i}`));
    expect(JSON.stringify(outcome.transcript)).not.toContain('cleared to save context');
    expect(recorded.map((c) => c.output.output.content)).toEqual(
      Array.from({ length: READS }, (_, i) => fileBody(i)),
    );

    const trims = events.filter((e) => e.type === 'AGENT_CONTEXT_TRIMMED');
    expect(trims.length).toBeGreaterThan(0);
    expect(trims[0].payload.results).toBeGreaterThan(0);
    expect(trims[0].payload.tokensCleared).toBeGreaterThanOrEqual(2000);
  });

  it('a stub once sent is sent the same way on every later call', async () => {
    const { requests } = await run({ trigger: 6000, keep: 2, clearAtLeast: 2000 });
    const firstStubbed = requests.findIndex((r) =>
      toolResults(r).some((b: any) => resultText(b).includes('cleared')),
    );
    expect(firstStubbed).toBeGreaterThan(0);
    const stub = resultText(toolResults(requests[firstStubbed])[0]);
    for (const r of requests.slice(firstStubbed)) expect(resultText(toolResults(r)[0])).toBe(stub);
  });

  it('sends everything when contextTrim is false', async () => {
    const { requests, events } = await run(false);
    const sent = toolResults(requests.at(-1));
    expect(sent.every((b: any) => !resultText(b).includes('cleared'))).toBe(true);
    expect(events.some((e) => e.type === 'AGENT_CONTEXT_TRIMMED')).toBe(false);
  });
});

describe('server-side context editing (Claude)', () => {
  it('asks the API to clear old results and sends the full history', async () => {
    const { outcome, requests, beta, events } = await run(
      { trigger: 6000, keep: 2, clearAtLeast: 2000 },
      'anthropic',
    );
    expect(outcome.kind).toBe('completed');
    expect(beta.every(Boolean)).toBe(true);
    for (const req of requests) {
      expect(req.betas).toContain('context-management-2025-06-27');
      expect(req.context_management).toEqual({
        edits: [
          {
            type: 'clear_tool_uses_20250919',
            trigger: { type: 'input_tokens', value: 6000 },
            keep: { type: 'tool_uses', value: 2 },
            clear_at_least: { type: 'input_tokens', value: 2000 },
            // Every tool whose results must stay, by wire name.
            exclude_tools: ['repo_write_file'],
          },
        ],
      });
    }
    // Nothing is cleared or dropped client-side: results and thinking go as they came.
    const last = requests.at(-1);
    expect(toolResults(last).every((b: any) => !resultText(b).includes('cleared'))).toBe(true);
    const assistant = last.messages.filter((m: any) => m.role === 'assistant');
    expect(assistant.every((m: any) => m.content[0].type === 'thinking')).toBe(true);

    // One event each time the API's cleared count changes.
    const trims = events.filter((e) => e.type === 'AGENT_CONTEXT_TRIMMED');
    expect(trims.map((e) => e.payload)).toEqual([
      expect.objectContaining({ server: true, results: 3, tokensCleared: 3000 }),
      expect.objectContaining({ server: true, results: 5, tokensCleared: 5000 }),
    ]);
  });

  it('sends no context editing when contextTrim is false', async () => {
    const { requests, beta, events } = await run(false, 'anthropic');
    expect(beta.some(Boolean)).toBe(false);
    for (const req of requests) {
      expect(req.context_management).toBeUndefined();
      expect(req.betas).toBeUndefined();
    }
    expect(events.some((e) => e.type === 'AGENT_CONTEXT_TRIMMED')).toBe(false);
  });

  it('uses the defaults when contextTrim is not set', async () => {
    const { requests } = await run(undefined, 'anthropic');
    expect(requests[0].context_management.edits[0]).toMatchObject({
      trigger: { value: 60_000 },
      keep: { value: 6 },
      clear_at_least: { value: 20_000 },
    });
  });
});
