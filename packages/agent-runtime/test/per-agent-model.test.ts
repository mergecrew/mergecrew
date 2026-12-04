/**
 * An agent's `model:` (lifecycle YAML) pins the model its turns run on,
 * written as `<providerKind>/<modelId>`, so a project can run the coder on
 * one provider and the reviewer on another, in either direction.
 */
import { describe, expect, it, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';

vi.mock('@mergecrew/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/llm')>();
  // No database here; pricing itself is covered in @mergecrew/llm.
  return {
    ...actual,
    priceFor: async () => ({
      price: {
        inputPerMillionUsd: 1,
        outputPerMillionUsd: 3,
        cacheReadPerMillionUsd: null,
        cacheWritePerMillionUsd: null,
      },
      source: 'catalog',
      matchedModelId: null,
    }),
  };
});

const { CapabilityRouter, CircuitBreaker, ProviderRegistry } = await import('@mergecrew/llm');
const { runAgentStep } = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const ERGO = 'global.amazon.ergo-1.0';
const SONNET = 'claude-sonnet-5-5';

/** A registry whose models answer once and record which model was built. */
class RecordingRegistry extends ProviderRegistry {
  built: string[] = [];
  override buildModel(id: string, modelId: string) {
    this.built.push(`${this.get(id).kind}/${modelId}`);
    return {
      invoke: async () =>
        new AIMessage({
          content: 'done',
          usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }),
    } as any;
  }
}

async function runAgent(registry: RecordingRegistry, kind: string, model: string | undefined) {
  const router = new CapabilityRouter(registry, new CircuitBreaker());
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: `step-${kind}`,
    agent: { kind, skills: [], ...(model ? { model } : {}) } as any,
    skills: { get: () => undefined } as any,
    router,
    // The org's default profile prefers Sonnet, then Ergo.
    llmProfile: {
      id: 'p',
      name: 'default',
      preferenceOrder: [`anthropic-1/${SONNET}`, `bedrock-1/${ERGO}`],
      capabilityRouting: {},
    },
    policy: {} as any,
    eventlog: { emit: async () => {} } as any,
    budget: new BudgetTracker({ usd: 10 }),
    buildSkillContext: () => ({}) as any,
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => ({ tools: true }),
    initialInput: 'go',
    onGateRequired: async () => 'approved',
    recordModelTurn: async () => {},
    recordToolCall: async () => {},
  });
  return outcome;
}

function registry() {
  return new RecordingRegistry([
    { id: 'anthropic-1', kind: 'anthropic', apiKey: 'sk-test', models: [SONNET] },
    {
      id: 'bedrock-1',
      kind: 'bedrock',
      awsRegion: 'us-west-2',
      awsBearerToken: 'ABSK-test-key-0000000000',
      models: [ERGO],
    },
  ]);
}

describe('per-agent model pinning in the agent loop', () => {
  it.each([
    ['coder on Ergo, reviewer on Sonnet 5.5', `bedrock/${ERGO}`, `anthropic/${SONNET}`],
    ['coder on Sonnet 5.5, reviewer on Ergo', `anthropic/${SONNET}`, `bedrock/${ERGO}`],
  ])('%s', async (_label, coderModel, reviewerModel) => {
    const reg = registry();
    const coder = await runAgent(reg, 'coder', coderModel);
    const reviewer = await runAgent(reg, 'reviewer', reviewerModel);
    expect(coder.kind).toBe('completed');
    expect(reviewer.kind).toBe('completed');
    expect(reg.built).toEqual([coderModel, reviewerModel]);
  });

  it('an agent without a model runs on the profile’s first choice', async () => {
    const reg = registry();
    await runAgent(reg, 'planner', undefined);
    expect(reg.built).toEqual([`anthropic/${SONNET}`]);
  });
});
