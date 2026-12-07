/**
 * A step that can commit is warned near its turn limit (at 85% of its
 * turns and again with 3 left) to commit what it has and stop. Read-only
 * kinds and steps without the commit skill get no warning.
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
  dueTurnLimitWarning,
  turnLimitWarningPoints,
  turnLimitWarningText,
  TURN_LIMIT_FINAL_TURNS,
  TURN_LIMIT_WARNING_FRACTION,
} = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const MODEL = 'claude-opus-5-5';

function toolUse(i: number) {
  return {
    id: `msg_${i}`,
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'tool_use', id: `tu_${i}`, name: 'repo_read_file', input: { path: 'a.ts' } }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}

/** Run a step whose model always reads a file, until its turns run out. */
async function run(opts: { kind: string; skills: string[]; maxSteps: number }) {
  const model = buildChatModel(
    { id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] },
    MODEL,
  ) as any;
  model.caller.maxRetries = 0;
  const requests: any[] = [];
  let i = 0;
  model.createClient = () => ({
    messages: {
      create: async (req: unknown) => {
        requests.push(structuredClone(req));
        return toolUse(i++);
      },
    },
  });
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: 'step',
    agent: {
      kind: opts.kind,
      skills: opts.skills,
      maxStepsPerRun: opts.maxSteps,
      maxToolCallsPerStep: 1000,
    } as any,
    skills: {
      get: (name: string) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        sideEffectClass: name === 'repo.read_file' ? 'read' : 'write_external',
      }),
      execute: vi.fn(async () => ({ output: 'x', brief: 'ok' })),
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
    initialInput: 'do the task',
    onGateRequired: async () => 'approved',
    recordModelTurn: async () => {},
    recordToolCall: async () => {},
  });
  return { outcome, requests };
}

/** The request indexes whose last user message is a turn-limit warning. */
function warnedAt(requests: any[]): Array<{ at: number; text: string }> {
  const out: Array<{ at: number; text: string }> = [];
  requests.forEach((req, at) => {
    const last = req.messages.at(-1);
    const text = JSON.stringify(last.content);
    if (last.role === 'user' && text.includes('turn')) out.push({ at, text });
  });
  return out;
}

describe('turnLimitWarningPoints', () => {
  it('warns at 85% of the turns and again with 3 turns left', () => {
    expect(TURN_LIMIT_WARNING_FRACTION).toBe(0.85);
    expect(TURN_LIMIT_FINAL_TURNS).toBe(3);
    expect(turnLimitWarningPoints(100)).toEqual({ early: 85, final: 97 });
    expect(turnLimitWarningPoints(40)).toEqual({ early: 34, final: 37 });
  });

  it('keeps only the final warning when the early one would not come first', () => {
    expect(turnLimitWarningPoints(20)).toEqual({ early: null, final: 17 });
    expect(turnLimitWarningPoints(10)).toEqual({ early: null, final: 7 });
  });

  it('sends no warning before the first turn', () => {
    expect(turnLimitWarningPoints(3)).toEqual({ early: null, final: null });
    expect(turnLimitWarningPoints(4)).toEqual({ early: null, final: 1 });
  });
});

describe('dueTurnLimitWarning', () => {
  it('is due once per threshold', () => {
    expect(dueTurnLimitWarning(84, 100, new Set())).toBeNull();
    expect(dueTurnLimitWarning(85, 100, new Set())).toBe('early');
    expect(dueTurnLimitWarning(86, 100, new Set(['early']))).toBeNull();
    expect(dueTurnLimitWarning(97, 100, new Set(['early']))).toBe('final');
    expect(dueTurnLimitWarning(98, 100, new Set(['early', 'final']))).toBeNull();
  });

  it('sends a missed warning at the next turn, the final one replacing the early one', () => {
    expect(dueTurnLimitWarning(90, 100, new Set())).toBe('early');
    expect(dueTurnLimitWarning(98, 100, new Set())).toBe('final');
  });

  it('tells the model to commit and list what is left', () => {
    for (const kind of ['early', 'final'] as const) {
      const text = turnLimitWarningText(kind, 3);
      expect(text).toContain('3 turns left');
      expect(text).toContain('repo.git.commit');
      expect(text).toMatch(/even if (the work is|it is) unfinished/);
      expect(text).toContain('left to do');
    }
  });
});

describe('turn-limit warnings in the agent loop', () => {
  it('warns a Coder bound to the commit skill at 85% and with 3 turns left', async () => {
    const { outcome, requests } = await run({
      kind: 'Coder',
      skills: ['repo.read_file', 'repo.git.commit'],
      maxSteps: 40,
    });
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'step_iteration_budget_exhausted' });
    expect(requests).toHaveLength(40);
    const warned = warnedAt(requests);
    expect(warned.map((w) => w.at)).toEqual([34, 37]);
    expect(warned[0]!.text).toContain('6 turns left');
    expect(warned[1]!.text).toContain('3 turns left');
    // The warning stays in the conversation (and the transcript).
    expect(JSON.stringify(requests[39].messages)).toContain('6 turns left');
    expect(JSON.stringify(outcome.transcript)).toContain('3 turns left');
  });

  it('does not warn a read-only kind', async () => {
    const { requests } = await run({
      kind: 'Planner',
      skills: ['repo.read_file', 'repo.git.commit'],
      maxSteps: 40,
    });
    expect(requests).toHaveLength(40);
    expect(warnedAt(requests)).toEqual([]);
  });

  it('does not warn a step that cannot commit', async () => {
    const { requests } = await run({ kind: 'Coder', skills: ['repo.read_file'], maxSteps: 40 });
    expect(warnedAt(requests)).toEqual([]);
  });
});
