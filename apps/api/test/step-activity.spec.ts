jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({ getGitHubAppCredentials: jest.fn(() => null) }));

import { NotFoundError, ValidationError } from '@mergecrew/domain';
import { RunService } from '../src/modules/run/run.service';
import { StepActivityService } from '../src/modules/run/step-activity.service';
import {
  MAX_MESSAGES,
  TOOL_CALL_PAGE,
  TOOL_IO_CAP,
  capJson,
  parseAfterSequence,
  transcriptMessages,
} from '../src/modules/run/step-activity';
import { ORG_A, ORG_B, fakeTenant, matches, serialTxPrisma } from './helpers';

const RUN_A = '44444444-4444-4444-8444-444444444444';
const RUN_A2 = '55555555-5555-4555-8555-555555555555';
const RUN_B = '33333333-3333-4333-8333-333333333333';
const STEP = '66666666-6666-4666-8666-666666666666';
const STEP_OTHER_RUN = '77777777-7777-4777-8777-777777777777';
const STEP_B = '88888888-8888-4888-8888-888888888888';

const runs = [
  {
    id: RUN_A,
    organizationId: ORG_A,
    project: { slug: 'web', organizationId: ORG_A, deletedAt: null },
  },
  {
    id: RUN_A2,
    organizationId: ORG_A,
    project: { slug: 'web', organizationId: ORG_A, deletedAt: null },
  },
  {
    id: RUN_B,
    organizationId: ORG_B,
    project: { slug: 'web', organizationId: ORG_B, deletedAt: null },
  },
];

const t0 = new Date('2026-01-01T10:00:00Z');
const at = (s: number) => new Date(t0.getTime() + s * 1000);

function stepRow(overrides: Record<string, unknown> = {}) {
  return {
    id: STEP,
    organizationId: ORG_A,
    workflowRun: { dailyRunId: RUN_A, organizationId: ORG_A },
    agentKind: 'Coder',
    graphNodeKey: 'coder',
    input: { agentRef: 'coder' },
    status: 'running',
    output: null,
    failureReason: null,
    startedAt: at(0),
    finishedAt: null,
    transcriptUrl: null,
    ...overrides,
  };
}

function toolRow(sequence: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `tc-${sequence}`,
    organizationId: ORG_A,
    agentStepId: STEP,
    sequence,
    skillName: 'repo.read_file',
    input: { path: `src/f${sequence}.ts` },
    output: { content: 'x', brief: `read src/f${sequence}.ts` },
    isError: false,
    sideEffectClass: 'read',
    startedAt: at(sequence),
    finishedAt: at(sequence + 0.5),
    ...overrides,
  };
}

function setup(
  opts: { steps?: Array<Record<string, unknown>>; tools?: Array<Record<string, unknown>> } = {},
) {
  const steps = opts.steps ?? [
    stepRow(),
    stepRow({ id: STEP_OTHER_RUN, workflowRun: { dailyRunId: RUN_A2, organizationId: ORG_A } }),
    stepRow({
      id: STEP_B,
      organizationId: ORG_B,
      workflowRun: { dailyRunId: RUN_B, organizationId: ORG_B },
    }),
  ];
  const tools = opts.tools ?? [toolRow(1), toolRow(2), toolRow(3)];
  const toolFind = jest.fn(async ({ where, take }: any) => {
    const { sequence, ...rest } = where;
    return tools
      .filter((t) => matches(t, rest))
      .filter((t) => (sequence?.gt === undefined ? true : (t.sequence as number) > sequence.gt))
      .sort((a, b) => (a.sequence as number) - (b.sequence as number))
      .slice(0, take);
  });
  const aggregate = jest.fn(async () => ({
    _sum: {
      usdEstimate: '0.12',
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 5000,
      cacheWriteTokens: 0,
    },
    _count: { _all: 3 },
  }));
  const { prisma, overlaps } = serialTxPrisma({
    dailyRun: { findFirst: async ({ where }: any) => runs.find((r) => matches(r, where)) ?? null },
    agentStep: {
      findFirst: async ({ where }: any) => steps.find((s) => matches(s, where)) ?? null,
    },
    toolCall: { findMany: toolFind },
    llmInvocation: { aggregate },
  });
  const tenant = fakeTenant({ organizationId: ORG_A, role: 'viewer' });
  const runSvc = new RunService(prisma, tenant, {} as any, {} as any, {} as any);
  const svc = new StepActivityService(prisma, tenant, runSvc);
  const read = jest.spyOn(svc, 'readTranscript').mockResolvedValue(null);
  return { svc, toolFind, aggregate, overlaps, read };
}

describe('StepActivityService.activity', () => {
  it('returns the step, its tool calls in order and live usage', async () => {
    const { svc, overlaps, read } = setup();
    const out = await svc.activity('web', RUN_A, STEP);
    expect(out.step).toMatchObject({
      id: STEP,
      runId: RUN_A,
      kind: 'Coder',
      agentRef: 'coder',
      status: 'running',
      live: true,
      usd: 0.12,
      modelCalls: 3,
      inputTokens: 1000,
      outputTokens: 200,
    });
    expect(out.toolCalls.map((t) => t.sequence)).toEqual([1, 2, 3]);
    expect(out.toolCalls[0]).toMatchObject({
      name: 'repo.read_file',
      input: { path: 'src/f1.ts' },
      inputTruncated: false,
      outputTruncated: false,
      durationMs: 500,
    });
    expect(out.lastSequence).toBe(3);
    expect(out.hasMore).toBe(false);
    // Still running: no transcript yet, and none is read.
    expect(out.transcript).toBe('pending');
    expect(read).not.toHaveBeenCalled();
    expect(overlaps).toEqual([]);
  });

  it('afterSequence returns only newer tool calls', async () => {
    const { svc, toolFind } = setup();
    const out = await svc.activity('web', RUN_A, STEP, '2');
    expect(out.toolCalls.map((t) => t.sequence)).toEqual([3]);
    expect(toolFind.mock.calls[0]![0].where).toEqual({
      organizationId: ORG_A,
      agentStepId: STEP,
      sequence: { gt: 2 },
    });
    const none = await svc.activity('web', RUN_A, STEP, '3');
    expect(none.toolCalls).toEqual([]);
    expect(none.lastSequence).toBe(3);
  });

  it('rejects a malformed afterSequence', async () => {
    const { svc } = setup();
    await expect(svc.activity('web', RUN_A, STEP, '-1')).rejects.toBeInstanceOf(ValidationError);
    await expect(svc.activity('web', RUN_A, STEP, 'abc')).rejects.toBeInstanceOf(ValidationError);
  });

  it("404s on another org's run and step", async () => {
    const { svc, toolFind } = setup();
    await expect(svc.activity('web', RUN_B, STEP_B)).rejects.toBeInstanceOf(NotFoundError);
    expect(toolFind).not.toHaveBeenCalled();
  });

  it('404s when the run is under another project slug', async () => {
    const { svc } = setup();
    await expect(svc.activity('other', RUN_A, STEP)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("404s on a step that belongs to another run, or another org's step through an own run", async () => {
    const { svc, toolFind } = setup();
    await expect(svc.activity('web', RUN_A, STEP_OTHER_RUN)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.activity('web', RUN_A, STEP_B)).rejects.toBeInstanceOf(NotFoundError);
    expect(toolFind).not.toHaveBeenCalled();
  });

  it('404s on ids that are not uuids without querying', async () => {
    const { svc, toolFind } = setup();
    await expect(svc.activity('web', RUN_A, 'nope')).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.activity('web', 'nope', STEP)).rejects.toBeInstanceOf(NotFoundError);
    expect(toolFind).not.toHaveBeenCalled();
  });

  it('caps large tool outputs and flags them', async () => {
    const { svc } = setup({
      tools: [toolRow(1, { output: { content: 'y'.repeat(TOOL_IO_CAP * 2) } })],
    });
    const out = await svc.activity('web', RUN_A, STEP);
    const tc = out.toolCalls[0]!;
    expect(tc.outputTruncated).toBe(true);
    expect(JSON.stringify(tc.output).length).toBeLessThan(TOOL_IO_CAP + 100);
    expect(tc.inputTruncated).toBe(false);
  });

  it('pages long tool call lists', async () => {
    const tools = Array.from({ length: TOOL_CALL_PAGE + 5 }, (_, i) => toolRow(i + 1));
    const { svc, read } = setup({
      steps: [stepRow({ status: 'done', finishedAt: at(500), transcriptUrl: 's3://b/k.json' })],
      tools,
    });
    const first = await svc.activity('web', RUN_A, STEP);
    expect(first.toolCalls).toHaveLength(TOOL_CALL_PAGE);
    expect(first.hasMore).toBe(true);
    expect(first.lastSequence).toBe(TOOL_CALL_PAGE);
    // The transcript waits for the last page.
    expect(read).not.toHaveBeenCalled();
    const second = await svc.activity('web', RUN_A, STEP, String(first.lastSequence));
    expect(second.toolCalls).toHaveLength(5);
    expect(second.hasMore).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("returns a finished step's output and the agent's messages from its transcript", async () => {
    const { svc, read } = setup({
      steps: [
        stepRow({
          agentKind: 'Planner',
          input: { agentRef: 'planner' },
          status: 'done',
          finishedAt: at(60),
          output: { planMarkdown: '## Goal\nShip it' },
          transcriptUrl: 's3://bucket/runs/r/steps/s-1.json',
        }),
      ],
    });
    read.mockResolvedValue({
      stepId: STEP,
      organizationId: ORG_A,
      messages: [
        { type: 'human', content: 'Plan the task' },
        {
          type: 'ai',
          content: [
            { type: 'thinking', thinking: 'secret reasoning', signature: 'sig' },
            { type: 'text', text: 'Reading the cart code first.' },
            { type: 'tool_use', id: 't1', name: 'repo.read_file', input: {} },
          ],
        },
        { type: 'tool', content: 'file body' },
        { type: 'ai', content: 'Here is the plan.' },
      ],
    });
    const out = await svc.activity('web', RUN_A, STEP);
    expect(read).toHaveBeenCalledWith('s3://bucket/runs/r/steps/s-1.json');
    expect(out.step.live).toBe(false);
    expect(out.output).toEqual({ planMarkdown: '## Goal\nShip it' });
    expect(out.transcript).toBe('available');
    expect(out.messages.map((m) => m.text)).toEqual([
      'Reading the cart code first.',
      'Here is the plan.',
    ]);
    expect(JSON.stringify(out)).not.toContain('secret reasoning');
  });

  it('says the transcript is missing or unavailable', async () => {
    const none = setup({ steps: [stepRow({ status: 'failed', finishedAt: at(5) })] });
    expect((await none.svc.activity('web', RUN_A, STEP)).transcript).toBe('missing');

    const unreadable = setup({
      steps: [stepRow({ status: 'done', finishedAt: at(5), transcriptUrl: 's3://b/k' })],
    });
    expect((await unreadable.svc.activity('web', RUN_A, STEP)).transcript).toBe('unavailable');

    // A document stamped with another step is never shown.
    const foreign = setup({
      steps: [stepRow({ status: 'done', finishedAt: at(5), transcriptUrl: 's3://b/k' })],
    });
    foreign.read.mockResolvedValue({
      stepId: STEP_B,
      messages: [{ type: 'ai', content: 'not yours' }],
    });
    const out = await foreign.svc.activity('web', RUN_A, STEP);
    expect(out.transcript).toBe('unavailable');
    expect(out.messages).toEqual([]);
  });
});

describe('capJson', () => {
  it('leaves small values alone', () => {
    const v = { path: 'a.ts', n: 3, ok: true, list: [1, 2], none: null };
    expect(capJson(v, 1000)).toEqual({ value: v, truncated: false });
  });

  it('cuts long strings and keeps the shape', () => {
    const out = capJson({ path: 'a.ts', content: 'z'.repeat(500) }, 100);
    expect(out.truncated).toBe(true);
    const v = out.value as { path: string; content: string };
    expect(v.path).toBe('a.ts');
    expect(v.content.endsWith('…')).toBe(true);
    expect(v.content.length).toBeLessThan(100);
  });

  it('ends long arrays with a count of what was left out', () => {
    const out = capJson(
      Array.from({ length: 100 }, (_, i) => `item-${i}`),
      50,
    );
    expect(out.truncated).toBe(true);
    const arr = out.value as string[];
    expect(arr[arr.length - 1]).toMatch(/^… \d+ more$/);
  });

  it('copes with a plain string', () => {
    expect(capJson('abc', 2)).toEqual({ value: 'ab…', truncated: true });
  });
});

describe('transcriptMessages', () => {
  it('keeps only assistant text', () => {
    const { messages } = transcriptMessages({
      messages: [
        { type: 'system', content: 'You are…' },
        { type: 'ai', content: [{ type: 'thinking', thinking: 'hmm' }] },
        { type: 'ai', content: [{ type: 'text', text: '  Done.  ' }] },
        { role: 'assistant', content: 'Also done.' },
      ],
    });
    expect(messages).toEqual([
      { text: 'Done.', truncated: false },
      { text: 'Also done.', truncated: false },
    ]);
  });

  it('keeps the latest messages when there are too many', () => {
    const many = Array.from({ length: MAX_MESSAGES + 3 }, (_, i) => ({
      type: 'ai',
      content: `m${i}`,
    }));
    const { messages, omitted } = transcriptMessages({ messages: many });
    expect(omitted).toBe(3);
    expect(messages).toHaveLength(MAX_MESSAGES);
    expect(messages[0]!.text).toBe('m3');
  });

  it('returns nothing for a malformed document', () => {
    expect(transcriptMessages(null).messages).toEqual([]);
    expect(transcriptMessages({ messages: 'x' }).messages).toEqual([]);
  });
});

describe('parseAfterSequence', () => {
  it('parses non-negative integers', () => {
    expect(parseAfterSequence(undefined)).toBeUndefined();
    expect(parseAfterSequence('')).toBeUndefined();
    expect(parseAfterSequence('0')).toBe(0);
    expect(parseAfterSequence('42')).toBe(42);
    expect(parseAfterSequence('-1')).toBeNull();
    expect(parseAfterSequence('1.5')).toBeNull();
    expect(parseAfterSequence(['1'])).toBeNull();
  });
});
