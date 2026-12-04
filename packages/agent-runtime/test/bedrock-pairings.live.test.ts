/**
 * Live check, skipped unless asked for: runs a Coder step and a Reviewer
 * step through the agent loop, once with the coder on Amazon Ergo and the
 * reviewer on Claude Sonnet 5.5, and once the other way round. Ergo goes
 * through a Bedrock provider that authenticates with a Bedrock API key;
 * Claude goes through the Anthropic API directly, never through Bedrock.
 *
 *   MERGECREW_LIVE_BEDROCK=1 AWS_BEARER_TOKEN_BEDROCK=… ANTHROPIC_API_KEY=… \
 *     [BEDROCK_REGION=us-west-2] \
 *     pnpm --filter @mergecrew/agent-runtime exec vitest run test/bedrock-pairings.live.test.ts
 *
 * Costs a few cents per run.
 */
import { describe, expect, it, vi } from 'vitest';
import { HumanMessage } from '@langchain/core/messages';

vi.mock('@mergecrew/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mergecrew/llm')>();
  // No database here; the built-in price list is enough for the budget.
  return {
    ...actual,
    priceFor: async (_org: string, kind: string) => ({
      price: actual.fallbackPrice(kind),
      source: 'fallback',
      matchedModelId: null,
    }),
  };
});

const { CapabilityRouter, CircuitBreaker, ProviderRegistry } = await import('@mergecrew/llm');
const { runAgentStep, parseReviewerVerdict, CODER_AGENT_KIND, REVIEWER_AGENT_KIND } =
  await import('../src/loop.js');
const { BudgetTracker } = await import('../src/budget.js');

const LIVE =
  process.env.MERGECREW_LIVE_BEDROCK === '1' &&
  !!process.env.AWS_BEARER_TOKEN_BEDROCK &&
  !!process.env.ANTHROPIC_API_KEY;
const ERGO = 'bedrock/global.amazon.ergo-1.0';
const SONNET = 'anthropic/claude-sonnet-5-5';

function makeRouter() {
  const token = process.env.AWS_BEARER_TOKEN_BEDROCK!;
  const apiKey = process.env.ANTHROPIC_API_KEY!;
  // The providers get their keys explicitly; make sure nothing else can.
  delete process.env.AWS_BEARER_TOKEN_BEDROCK;
  delete process.env.ANTHROPIC_API_KEY;
  const registry = new ProviderRegistry([
    {
      id: 'bedrock-live',
      kind: 'bedrock',
      awsRegion: process.env.BEDROCK_REGION ?? 'us-west-2',
      awsBearerToken: token,
      // Ergo only: Claude runs on the Anthropic API below.
      models: ['global.amazon.ergo-1.0'],
    },
    { id: 'anthropic-live', kind: 'anthropic', apiKey, models: ['claude-sonnet-5-5'] },
  ]);
  return { registry, router: new CapabilityRouter(registry, new CircuitBreaker()), token };
}

async function step(
  router: InstanceType<typeof CapabilityRouter>,
  kind: string,
  model: string,
  input: string,
) {
  const turns: Array<{ modelId: string; usage: unknown }> = [];
  const outcome = await runAgentStep({
    organizationId: 'org',
    projectId: 'proj',
    runId: 'run',
    workflowRunId: 'wfr',
    agentStepId: `live-${kind}`,
    agent: { kind, skills: [], model, maxStepsPerRun: 4 } as any,
    skills: { get: () => undefined } as any,
    router,
    llmProfile: { id: 'p', name: 'default', preferenceOrder: [], capabilityRouting: {} },
    policy: {} as any,
    eventlog: { emit: async () => {} } as any,
    budget: new BudgetTracker({ usd: 2 }),
    buildSkillContext: () => ({}) as any,
    abortSignal: new AbortController().signal,
    capabilityFromAgent: () => ({ tools: true }),
    initialInput: input,
    onGateRequired: async () => 'approved',
    recordModelTurn: async (t: any) => void turns.push({ modelId: t.modelId, usage: t.usage }),
    recordToolCall: async () => {},
  });
  return { outcome, turns };
}

const TASK =
  'Write a TypeScript function `slugify(title: string): string` that lowercases, trims, ' +
  'replaces runs of non-alphanumerics with a single "-", and strips leading/trailing "-". ' +
  'You have no tools in this step: reply with the complete file contents in one fenced code block.';

describe.skipIf(!LIVE)(
  'live: coder and reviewer on Ergo (Bedrock) and Sonnet (Anthropic API)',
  () => {
    const { router, registry, token } = LIVE ? makeRouter() : ({} as ReturnType<typeof makeRouter>);

    it.each([
      ['coder on Ergo, reviewer on Sonnet 5.5', ERGO, SONNET],
      ['coder on Sonnet 5.5, reviewer on Ergo', SONNET, ERGO],
    ])(
      '%s',
      async (_label, coderModel, reviewerModel) => {
        const coder = await step(router, CODER_AGENT_KIND, coderModel, TASK);
        expect(coder.outcome.kind).toBe('completed');
        expect(coder.turns.map((t) => t.modelId)).toEqual([coderModel.split('/')[1]]);
        const code = (coder.outcome as { output: string }).output;
        expect(code).toMatch(/slugify/);

        const reviewer = await step(
          router,
          REVIEWER_AGENT_KIND,
          reviewerModel,
          `Review this change for a task that asked for: ${TASK}\n\nThe change:\n\n${code}\n\n` +
            'You have no tools in this step; review the code above as given.',
        );
        expect(reviewer.outcome.kind).toBe('completed');
        expect(reviewer.turns.map((t) => t.modelId)).toEqual([reviewerModel.split('/')[1]]);
        const verdict = parseReviewerVerdict((reviewer.outcome as { output: string }).output);
        expect(verdict?.verdict).toMatch(/^(approve|request_changes)$/);
        console.log(
          `${_label}: coder ${JSON.stringify(coder.turns[0]!.usage)}; reviewer ${verdict?.verdict} ${JSON.stringify(reviewer.turns[0]!.usage)}`,
        );
      },
      300_000,
    );

    it('Ergo calls a tool through Converse', async () => {
      const model = registry.buildModel('bedrock-live', 'global.amazon.ergo-1.0');
      const readFile = {
        type: 'function' as const,
        function: {
          name: 'repo_read_file',
          description: 'Read a file from the repository',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      };
      const reply = await model.bindTools!([readFile]).invoke([
        new HumanMessage('Read src/index.ts using the tool before answering. What does it export?'),
      ]);
      expect(reply.tool_calls?.[0]).toMatchObject({
        name: 'repo_read_file',
        args: { path: 'src/index.ts' },
      });
      expect(token).toBeTruthy();
    }, 120_000);
  },
);
