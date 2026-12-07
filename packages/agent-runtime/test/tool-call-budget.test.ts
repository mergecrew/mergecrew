/**
 * The tool-call budget (`maxToolCallsPerStep`):
 *   - every kind is warned at 85% of it and again with 10 calls left,
 *     once each;
 *   - when a turn's calls run past it, each call not run gets a refusal
 *     and the model gets one more turn, with tool_choice none, to give its
 *     final answer, which completes the step;
 *   - a grace reply that still calls tools (or says nothing) fails the
 *     step with tool_call_budget_exhausted.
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
  dueToolCallWarning,
  toolCallWarningPoints,
  toolCallWarningText,
  TOOL_CALL_FINAL_CALLS_LEFT,
  TOOL_CALL_LIMIT_FINAL_ANSWER,
  TOOL_CALL_LIMIT_REFUSAL,
  TOOL_CALL_WARNING_FRACTION,
} = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const MODEL = 'claude-opus-5-5';

function reply(i: number, content: unknown[], stop: string) {
  return {
    id: `msg_${i}`,
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}

/** A turn that reads `n` files in parallel. */
function reads(i: number, n: number) {
  return reply(
    i,
    Array.from({ length: n }, (_, k) => ({
      type: 'tool_use',
      id: `tu_${i}_${k}`,
      name: 'repo_read_file',
      input: { path: `f${k}.ts` },
    })),
    'tool_use',
  );
}

const text = (i: number, t: string) => reply(i, t ? [{ type: 'text', text: t }] : [], 'end_turn');

/** Text of a request's last user message. */
function lastUserText(req: any): string {
  return JSON.stringify(req.messages.at(-1).content);
}

const isGraceRequest = (req: any) => lastUserText(req).includes('no more tools will run');

/**
 * Run a step whose model reads `perTurn` files per turn; once it is asked
 * for its final answer, `graceReply` decides what it sends.
 */
async function run(opts: {
  kind: string;
  skills: string[];
  maxToolCalls: number;
  perTurn?: number;
  graceReply?: (i: number) => unknown;
}) {
  const model = buildChatModel(
    { id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] },
    MODEL,
  ) as any;
  model.caller.maxRetries = 0;
  const requests: any[] = [];
  let i = 0;
  model.createClient = () => ({
    messages: {
      create: async (req: any) => {
        requests.push(structuredClone(req));
        const n = i++;
        if (isGraceRequest(req)) return (opts.graceReply ?? ((k) => text(k, 'The plan.')))(n);
        return reads(n, opts.perTurn ?? 1);
      },
    },
  });
  const execute = vi.fn(async () => ({ output: 'x', brief: 'ok' }));
  const events: any[] = [];
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: 'step',
    agent: {
      kind: opts.kind,
      skills: opts.skills,
      maxStepsPerRun: 500,
      maxToolCallsPerStep: opts.maxToolCalls,
    } as any,
    skills: {
      get: (name: string) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        sideEffectClass: name === 'repo.read_file' ? 'read' : 'write_external',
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
    eventlog: { emit: async (e: unknown) => void events.push(e) } as any,
    budget: new BudgetTracker(undefined),
    buildSkillContext: () => ({}) as any,
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => ({ tools: true }) as any,
    initialInput: 'do the task',
    onGateRequired: async () => 'approved',
    recordModelTurn: async () => {},
    recordToolCall: async () => {},
  });
  return { outcome: outcome as any, requests, execute, events };
}

/** Request indexes whose last user message carries a tool-call warning. */
function warnedAt(requests: any[]): Array<{ at: number; text: string }> {
  const out: Array<{ at: number; text: string }> = [];
  requests.forEach((req, at) => {
    const t = lastUserText(req);
    if (t.includes('tool calls for this step') && !isGraceRequest(req)) out.push({ at, text: t });
  });
  return out;
}

describe('toolCallWarningPoints', () => {
  it('warns at 85% of the calls and again with 10 left', () => {
    expect(TOOL_CALL_WARNING_FRACTION).toBe(0.85);
    expect(TOOL_CALL_FINAL_CALLS_LEFT).toBe(10);
    expect(toolCallWarningPoints(120)).toEqual({ early: 102, final: 110 });
    expect(toolCallWarningPoints(200)).toEqual({ early: 170, final: 190 });
  });

  it('keeps only the final warning when the early one would not come first', () => {
    expect(toolCallWarningPoints(40)).toEqual({ early: null, final: 30 });
  });

  it('sends no warning before the first call', () => {
    expect(toolCallWarningPoints(10)).toEqual({ early: null, final: null });
    expect(toolCallWarningPoints(11)).toEqual({ early: null, final: 1 });
  });
});

describe('dueToolCallWarning', () => {
  it('is due once per threshold, also when parallel calls jump past it', () => {
    expect(dueToolCallWarning(101, 120, new Set())).toBeNull();
    expect(dueToolCallWarning(104, 120, new Set())).toBe('early');
    expect(dueToolCallWarning(106, 120, new Set(['early']))).toBeNull();
    expect(dueToolCallWarning(112, 120, new Set(['early']))).toBe('final');
    expect(dueToolCallWarning(115, 120, new Set(['early', 'final']))).toBeNull();
    // Straight past both: only the final one.
    expect(dueToolCallWarning(111, 120, new Set())).toBe('final');
  });

  it('tells a read-only step to answer and a committing step to commit', () => {
    const readOnly = toolCallWarningText(102, 120, false);
    expect(readOnly).toContain('used 102 of your 120 tool calls');
    expect(readOnly).toContain('18 left');
    expect(readOnly).toContain('Stop exploring');
    expect(readOnly).toContain('final answer');
    expect(readOnly).not.toContain('repo.git.commit');
    const commits = toolCallWarningText(110, 120, true);
    expect(commits).toContain('10 left');
    expect(commits).toContain('repo.git.commit');
    expect(commits).toContain('left to do');
  });
});

describe('tool-call budget in the agent loop', () => {
  it('warns a read-only Planner at 85% and with 10 calls left, once each', async () => {
    const { outcome, requests } = await run({
      kind: 'Planner',
      skills: ['repo.read_file'],
      maxToolCalls: 40,
    });
    expect(outcome.kind).toBe('completed');
    // 40 calls: early (34) is not before final (30), so only the final one.
    const warned = warnedAt(requests);
    expect(warned.map((w) => w.at)).toEqual([30]);
    expect(warned[0]!.text).toContain('used 30 of your 40 tool calls');
    expect(warned[0]!.text).not.toContain('repo.git.commit');
  });

  it('warns a Coder at both points, telling it to commit', async () => {
    const { requests } = await run({
      kind: 'Coder',
      skills: ['repo.read_file', 'repo.git.commit'],
      maxToolCalls: 120,
      perTurn: 4,
    });
    const warned = warnedAt(requests);
    // 4 calls per turn: 104 calls after turn 26, 112 after turn 28.
    expect(warned.map((w) => w.at)).toEqual([26, 28]);
    expect(warned[0]!.text).toContain('used 104 of your 120');
    expect(warned[1]!.text).toContain('used 112 of your 120');
    for (const w of warned) expect(w.text).toContain('repo.git.commit');
  });

  it('answers every refused call, then asks for the final answer without tools', async () => {
    const { outcome, requests, execute, events } = await run({
      kind: 'Planner',
      skills: ['repo.read_file'],
      maxToolCalls: 5,
      perTurn: 3,
    });
    // Turn 1 runs 3 calls, turn 2 runs 2 and the 3rd is refused.
    expect(execute).toHaveBeenCalledTimes(5);
    expect(requests).toHaveLength(3);
    const grace = requests[2];
    expect(isGraceRequest(grace)).toBe(true);
    expect(grace.tool_choice).toEqual({ type: 'none' });
    expect(grace.tools.length).toBeGreaterThan(0);
    // Every tool_use in the conversation has its tool_result.
    const uses = grace.messages.flatMap((m: any) =>
      Array.isArray(m.content) ? m.content.filter((c: any) => c.type === 'tool_use') : [],
    );
    const results = grace.messages.flatMap((m: any) =>
      Array.isArray(m.content) ? m.content.filter((c: any) => c.type === 'tool_result') : [],
    );
    expect(uses).toHaveLength(6);
    expect(results.map((r: any) => r.tool_use_id).sort()).toEqual(
      uses.map((u: any) => u.id).sort(),
    );
    const refused = results.filter((r: any) =>
      JSON.stringify(r.content).includes(TOOL_CALL_LIMIT_REFUSAL),
    );
    expect(refused.map((r: any) => r.tool_use_id)).toEqual(['tu_1_2']);
    expect(lastUserText(grace)).toContain(
      JSON.stringify(TOOL_CALL_LIMIT_FINAL_ANSWER).slice(1, -1),
    );
    // The answer completes the step.
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: 'The plan.',
      toolCallsMade: 5,
      toolCallLimitReached: true,
    });
    expect(events.filter((e) => e.type === 'AGENT_TOOL_CALL_LIMIT_REACHED')).toEqual([
      expect.objectContaining({ payload: { maxToolCalls: 5, refused: 1, graceTurn: true } }),
    ]);
  });

  it('refuses the whole turn when the budget ran out exactly at the last one', async () => {
    const { outcome, requests, execute } = await run({
      kind: 'Reviewer',
      skills: ['repo.read_file'],
      maxToolCalls: 4,
      perTurn: 2,
      graceReply: (i) => text(i, '{"verdict":"approve"}'),
    });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(requests).toHaveLength(4);
    expect(outcome).toMatchObject({ kind: 'completed', output: '{"verdict":"approve"}' });
  });

  it('fails when the grace reply still calls a tool', async () => {
    const { outcome, requests, execute } = await run({
      kind: 'Planner',
      skills: ['repo.read_file'],
      maxToolCalls: 3,
      graceReply: (i) => reads(i, 1),
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(requests).toHaveLength(5);
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'tool_call_budget_exhausted' });
    expect(outcome.transcript.length).toBeGreaterThan(0);
  });

  it('fails when the grace reply says nothing', async () => {
    const { outcome, requests } = await run({
      kind: 'Coder',
      skills: ['repo.read_file', 'repo.git.commit'],
      maxToolCalls: 3,
      graceReply: (i) => text(i, ''),
    });
    expect(requests).toHaveLength(5);
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'tool_call_budget_exhausted' });
  });
});
