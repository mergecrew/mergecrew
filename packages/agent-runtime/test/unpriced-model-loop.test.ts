/**
 * A turn on a model with no price row is charged at a conservative
 * stand-in rate, never $0, so USD budgets and caps still count it, and
 * the step's timeline says the price was missing (#883).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@mergecrew/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/llm')>();
  // The price table is empty; pricing itself is covered in @mergecrew/llm.
  return {
    ...actual,
    priceFor: async (_org: string, kind: string, modelId: string) =>
      modelId === 'claude-opus-5-5'
        ? {
            price: {
              inputPerMillionUsd: 4,
              outputPerMillionUsd: 20,
              cacheReadPerMillionUsd: 0.2,
              cacheWritePerMillionUsd: 5,
            },
            source: 'catalog',
            matchedModelId: modelId,
          }
        : { price: actual.fallbackPrice(kind), source: 'fallback', matchedModelId: null },
  };
});

const { buildChatModel, fallbackPrice } = await import('@mergecrew/llm');
const { runAgentStep } = await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

function reply(modelId: string) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: modelId,
    content: [{ type: 'text', text: 'done' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1_000_000, output_tokens: 100_000 },
  };
}

async function runOn(modelId: string) {
  const model = buildChatModel(
    { id: 'p', kind: 'anthropic', apiKey: 'sk-test', models: [] },
    modelId,
  );
  (model as any).createClient = () => ({ messages: { create: async () => reply(modelId) } });
  const events: any[] = [];
  const turns: any[] = [];
  const budget = new BudgetTracker({ usd: 1 });
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: 'step',
    agent: { kind: 'Planner', skills: [] } as any,
    skills: { get: () => undefined } as any,
    router: {
      resolve: () => ({ providerId: 'p', modelId }),
      recordOutcome: () => {},
      registryHandle: () => ({ get: () => ({ kind: 'anthropic' }), buildModel: () => model }),
    } as any,
    llmProfile: {} as any,
    policy: {} as any,
    eventlog: { emit: async (e: unknown) => void events.push(e) } as any,
    budget,
    buildSkillContext: () => ({}) as any,
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => 'general' as any,
    initialInput: 'plan the work',
    onGateRequired: async () => 'approved',
    recordModelTurn: async (t) => void turns.push(t),
    recordToolCall: async () => {},
  });
  return { outcome, events, turns, budget };
}

describe('runAgentStep on an unpriced model', () => {
  it('records the turn at the stand-in rate and emits MODEL_PRICE_MISSING', async () => {
    const { outcome, events, turns, budget } = await runOn('claude-unknown-9');
    expect(outcome.kind).toBe('completed');

    const fb = fallbackPrice('anthropic');
    const expected = fb.inputPerMillionUsd * 1 + fb.outputPerMillionUsd * 0.1;
    expect(turns[0].usdEstimate).toBeCloseTo(expected, 10);
    expect(budget.snapshot().usd).toBeCloseTo(expected, 10);
    expect(budget.exhausted()).toEqual({ exhausted: true, reason: 'usd' });

    const missing = events.filter((e) => e.type === 'MODEL_PRICE_MISSING');
    expect(missing).toHaveLength(1);
    expect(missing[0].payload).toMatchObject({
      providerKind: 'anthropic',
      modelId: 'claude-unknown-9',
    });
  });

  it('prices a listed model without a warning', async () => {
    const { turns, events } = await runOn('claude-opus-5-5');
    // $4 / $20 per MTok.
    expect(turns[0].usdEstimate).toBeCloseTo(4 + 2, 10);
    expect(events.some((e) => e.type === 'MODEL_PRICE_MISSING')).toBe(false);
  });
});
