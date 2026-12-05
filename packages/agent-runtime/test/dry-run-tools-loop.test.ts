/**
 * Dry run covers agent tools: when the step's skill context says dry
 * run, a tool that would open a pull request is skipped. The model gets
 * a "skipped" tool result (not an error), the step carries on, and the
 * timeline's tool-call event says the tool was skipped.
 */
import { describe, expect, it, vi } from 'vitest';
import { SkillExecutor, type AnySkill } from '@mergecrew/skills';

vi.mock('@mergecrew/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/llm')>();
  // Pricing reads the database; it's covered in @mergecrew/llm.
  return {
    ...actual,
    priceFor: async (_org: string, kind: string) => ({
      price: actual.fallbackPrice(kind),
      source: 'catalog',
      matchedModelId: null,
    }),
  };
});

const { buildChatModel } = await import('@mergecrew/llm');
const { runAgentStep } = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const MODEL = 'claude-opus-5-5';

function toolUseReply() {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [
      {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'repo_git_open_pr',
        input: { title: 'Fix the bug', body: 'Fixes it.' },
      },
    ],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 20 },
  };
}

function doneReply() {
  return {
    id: 'msg_2',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: 'done' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 5 },
  };
}

async function runWith(dryRun: boolean) {
  const openPr = vi.fn(async () => ({ output: { number: 7 }, brief: 'PR #7' }));
  const skill: AnySkill = {
    name: 'repo.git.open_pr',
    description: 'Push the current branch and open a Pull Request.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, body: { type: 'string' } },
    },
    sideEffectClass: 'write_external',
    capabilities: ['git.write', 'net.outbound'],
    execute: openPr,
  };
  const skills = new SkillExecutor({ requirePolicyForHighImpact: false });
  skills.register(skill);

  const requests: any[] = [];
  const replies = [toolUseReply(), doneReply()];
  const model = buildChatModel(
    { id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] },
    MODEL,
  );
  (model as any).createClient = () => ({
    messages: {
      create: async (req: unknown) => {
        requests.push(req);
        return replies.shift();
      },
    },
  });

  const events: any[] = [];
  const toolCalls: any[] = [];
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: 'step',
    agent: { kind: 'SRE', skills: ['repo.git.open_pr'] } as any,
    skills,
    router: {
      resolve: () => ({ providerId: 'p', modelId: MODEL }),
      recordOutcome: () => {},
      registryHandle: () => ({ get: () => ({ kind: 'anthropic' }), buildModel: () => model }),
    } as any,
    llmProfile: {} as any,
    policy: { checkCall: async () => ({ ok: true }) } as any,
    eventlog: { emit: async (e: unknown) => void events.push(e) } as any,
    budget: new BudgetTracker({}),
    buildSkillContext: () => ({
      organizationId: 'org',
      projectId: 'proj',
      abortSignal: new AbortController().signal,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      adapters: {},
      dryRun,
    }),
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => 'general' as any,
    initialInput: 'ship the fix',
    onGateRequired: async () => 'approved',
    recordModelTurn: async () => {},
    recordToolCall: async (c) => void toolCalls.push(c),
  });
  const toolResultSent = JSON.stringify(requests[1]?.messages ?? []);
  return { outcome, events, toolCalls, openPr, toolResultSent };
}

describe('agent tools in dry run', () => {
  it('skips a write_external tool and tells the model, without failing the step', async () => {
    const { outcome, events, toolCalls, openPr, toolResultSent } = await runWith(true);
    expect(outcome.kind).toBe('completed');
    expect(openPr).not.toHaveBeenCalled();
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({ skillName: 'repo.git.open_pr', isError: false });
    expect(toolCalls[0].output).toMatchObject({ output: { skipped: true, reason: 'dry_run' } });
    const call = events.find((e) => e.type === 'AGENT_TOOL_CALL');
    expect(call.payload).toMatchObject({
      name: 'repo.git.open_pr',
      brief: 'dry run: repo.git.open_pr skipped',
    });
    expect(toolResultSent).toContain('dry run');
  });

  it('runs the tool when the project is not in dry run', async () => {
    const { outcome, events, openPr } = await runWith(false);
    expect(outcome.kind).toBe('completed');
    expect(openPr).toHaveBeenCalledTimes(1);
    const call = events.find((e) => e.type === 'AGENT_TOOL_CALL');
    expect(call.payload).toMatchObject({ name: 'repo.git.open_pr', brief: 'PR #7' });
  });
});
