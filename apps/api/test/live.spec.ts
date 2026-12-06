jest.mock('@mergecrew/db', () => ({ withTenant: jest.fn(), withSystem: jest.fn(), getPrisma: jest.fn() }));

import { NotFoundError } from '@mergecrew/domain';
import {
  LiveService,
  liveIssue,
  liveSteps,
  runTitle,
  toLiveEvent,
} from '../src/modules/run/live.service';
import { LiveController } from '../src/modules/run/live.controller';
import type { EventlogService } from '../src/common/eventlog.service';
import { ORG_A, ORG_B, fakePrisma, fakeTenant, matches, serialTxPrisma } from './helpers';

const projects = [
  { id: 'p-b', slug: 'web', organizationId: ORG_B, deletedAt: null, runsPausedAt: null },
  { id: 'p-a', slug: 'web', organizationId: ORG_A, deletedAt: null, runsPausedAt: null },
];

const RUN = '44444444-4444-4444-8444-444444444444';

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN,
    status: 'running',
    scheduledAt: new Date('2026-01-01T10:00:00Z'),
    startedAt: new Date('2026-01-01T10:00:05Z'),
    finishedAt: null,
    metadata: { manual: true },
    workflowRuns: [
      {
        steps: [
          {
            id: 's1',
            agentKind: 'Planner',
            graphNodeKey: 'planner',
            input: { agentRef: 'planner' },
            status: 'done',
            startedAt: new Date('2026-01-01T10:00:06Z'),
            finishedAt: new Date('2026-01-01T10:02:16Z'),
            totalUsdEstimate: '0.40',
          },
          {
            id: 's2',
            agentKind: 'Coder',
            graphNodeKey: 'coder',
            input: { agentRef: 'coder' },
            status: 'running',
            startedAt: new Date('2026-01-01T10:02:20Z'),
            finishedAt: null,
            totalUsdEstimate: '0.35',
          },
        ],
      },
    ],
    changesets: [{ title: 'feat: add a thing', prUrl: 'https://github.com/o/r/pull/7', prNumber: 7 }],
    intentsPicked: [{ body: '[small] Add a dark mode toggle\n\nMore detail here.' }],
    ...overrides,
  };
}

function setup() {
  const dailyRunFindMany = jest.fn(async ({ where }: any) =>
    where.status.in.includes('running') ? [run()] : [run({ id: 'done-1', status: 'done' })],
  );
  const eventFindMany = jest.fn(async ({ where }: any) =>
    where.type === 'AGENT_STEP_SKIPPED'
      ? []
      : [
          {
            id: 1n,
            eventId: 'e1',
            dailyRunId: RUN,
            agentStepId: 's1',
            type: 'AGENT_STEP_STARTED',
            actor: { kind: 'system' },
            payload: { agentRef: 'planner' },
            occurredAt: new Date('2026-01-01T10:00:06Z'),
          },
          {
            id: 3n,
            eventId: 'e3',
            dailyRunId: RUN,
            agentStepId: 's1',
            type: 'PLAN_PROPOSED',
            actor: { kind: 'agent', agentKind: 'Planner' },
            payload: { planMarkdown: '# Plan\n'.repeat(500) },
            occurredAt: new Date('2026-01-01T10:01:00Z'),
          },
        ],
  );
  const eventFindFirst = jest.fn(async () => ({
    id: 2n,
    eventId: 'e2',
    dailyRunId: RUN,
    agentStepId: 's1',
    type: 'AGENT_TOOL_CALL',
    actor: { kind: 'agent', agentKind: 'Planner' },
    payload: { name: 'repo.read_file', brief: 'read src/a.ts lines 1-40', isError: false },
    occurredAt: new Date('2026-01-01T10:00:30Z'),
  }));
  const tx = {
    project: {
      findFirst: jest.fn(async ({ where }: any) => projects.find((p) => matches(p, where)) ?? null),
    },
    dailyRun: { findMany: dailyRunFindMany },
    intentInboxItem: {
      findMany: jest.fn(async () => [{ id: 'i1', body: 'Write the docs', createdAt: new Date('2026-01-01T09:00:00Z') }]),
      count: jest.fn(async () => 3),
    },
    schedule: {
      findUnique: jest.fn(async () => ({ enabled: true, cron: '0 8 * * 1-5', timezone: 'UTC', nextFireAt: null })),
    },
    organization: { findUnique: jest.fn(async () => ({ dailyBudgetUsd: '50.00', runsPausedAt: null })) },
    llmInvocation: { aggregate: jest.fn(async () => ({ _sum: { usdEstimate: '12.5' } })) },
    timelineEvent: { findMany: eventFindMany, findFirst: eventFindFirst },
  };
  const svc = new LiveService(fakePrisma(tx), fakeTenant({ organizationId: ORG_A, role: 'viewer' }));
  const handlers: Array<(m: unknown) => void> = [];
  const subscribe = jest.fn(async (_ch: string, h: (m: unknown) => void) => {
    handlers.push(h);
    return async () => {};
  });
  const elSvc = { pubsubHandle: () => ({ subscribe }) } as unknown as EventlogService;
  return { svc, tx, subscribe, handlers, elSvc };
}

function fakeRes() {
  return { set: jest.fn(), flushHeaders: jest.fn(), write: jest.fn() } as any;
}

describe('toLiveEvent', () => {
  it('keeps who/what/brief and drops large payloads', () => {
    const e = toLiveEvent({
      eventId: 'x',
      dailyRunId: 'r',
      agentStepId: 's',
      type: 'REVIEW_CHANGES_REQUESTED',
      actor: { kind: 'agent', agentKind: 'Reviewer' },
      payload: { reasoning: 'long text', requestedChanges: ['a', 'b'] },
      occurredAt: new Date('2026-01-01T00:00:00Z'),
    });
    expect(e).toEqual({
      id: 'x',
      runId: 'r',
      type: 'REVIEW_CHANGES_REQUESTED',
      at: '2026-01-01T00:00:00.000Z',
      stepId: 's',
      agentKind: 'Reviewer',
      p: {},
    });
  });

  it('accepts pubsub messages (id + ISO string) and trims long briefs', () => {
    const e = toLiveEvent({
      id: 'y',
      dailyRunId: 'r',
      type: 'AGENT_TOOL_CALL',
      payload: { name: 'repo.edit_file', brief: 'x'.repeat(500), isError: true },
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(e?.id).toBe('y');
    expect(e?.p.brief?.length).toBe(160);
    expect(e?.p.isError).toBe(true);
  });

  it('ignores types the page does not use and events without a run', () => {
    expect(toLiveEvent({ eventId: 'z', dailyRunId: 'r', type: 'SLO_BREACHING' })).toBeNull();
    expect(toLiveEvent({ eventId: 'z', dailyRunId: null, type: 'RUN_STARTED' })).toBeNull();
  });

  it('only forwards https PR links', () => {
    const e = toLiveEvent({
      eventId: 'c',
      dailyRunId: 'r',
      type: 'CHANGESET_OPENED',
      payload: { prUrl: 'javascript:alert(1)', prNumber: 3 },
    });
    expect(e?.p).toEqual({ prNumber: 3 });
  });
});

describe('runTitle', () => {
  it('uses the picked task without its budget tag, else the PR title', () => {
    expect(runTitle([{ body: '[docs]  Fix the README\nbody' }], [])).toBe('Fix the README');
    expect(runTitle([], [{ title: null }, { title: 'feat: x' }])).toBe('feat: x');
    expect(runTitle([], [])).toBeNull();
    expect(runTitle([{ body: 'Fix the README' }], [], 'Add a CSV export')).toBe('Add a CSV export');
  });
});

describe('liveIssue', () => {
  it('links GitHub issues only', () => {
    expect(liveIssue({ issueUrl: 'https://github.com/acme/web/issues/4', issueNumber: 4 })).toEqual({
      url: 'https://github.com/acme/web/issues/4',
      number: 4,
    });
    expect(liveIssue({ issueUrl: 'javascript:alert(1)//github.com/x/issues/1' })).toBeNull();
    expect(liveIssue({ issueUrl: null })).toBeNull();
    expect(liveIssue(undefined)).toBeNull();
  });
});

describe('liveSteps', () => {
  const at = (s: string) => new Date(`2026-01-01T${s}Z`);
  const step = (
    id: string,
    ref: string,
    kind: string,
    status: string,
    start: string | null,
    end: string | null,
    usd = '0',
  ) => ({
    id,
    agentKind: kind,
    graphNodeKey: ref,
    input: { agentRef: ref, workflowRunId: 'w' },
    status,
    startedAt: start ? at(start) : null,
    finishedAt: end ? at(end) : null,
    totalUsdEstimate: usd,
  });

  it('lists steps oldest first with timings, cost and an attempt number per agent', () => {
    const steps = liveSteps(
      [
        {
          steps: [
            step('c2', 'coder', 'Coder', 'running', '10:20:00', null, '0.10'),
            step('p', 'planner', 'Planner', 'done', '10:00:00', '10:02:00', '0.20'),
            step('q', 'reviewer', 'Reviewer', 'pending', null, null),
            step('c1', 'coder', 'Coder', 'done', '10:02:05', '10:12:00', '0.90'),
            step('r1', 'reviewer', 'Reviewer', 'done', '10:12:05', '10:19:55', '0.30'),
          ],
        },
        { steps: [step('sec', 'security_reviewer', 'Reviewer', 'done', '10:19:56', '10:19:58')] },
      ],
      new Set(['sec']),
    );
    expect(steps.map((s) => [s.id, s.ref, s.attempt, s.status])).toEqual([
      ['p', 'planner', 1, 'done'],
      ['c1', 'coder', 1, 'done'],
      ['r1', 'reviewer', 1, 'done'],
      ['sec', 'security_reviewer', 1, 'skipped'],
      ['c2', 'coder', 2, 'running'],
      ['q', 'reviewer', 2, 'pending'],
    ]);
    expect(steps[1]).toEqual({
      id: 'c1',
      ref: 'coder',
      kind: 'Coder',
      attempt: 1,
      status: 'done',
      startedAt: '2026-01-01T10:02:05.000Z',
      finishedAt: '2026-01-01T10:12:00.000Z',
      usd: 0.9,
    });
    expect(steps[4]).toMatchObject({
      startedAt: '2026-01-01T10:20:00.000Z',
      finishedAt: null,
      usd: 0.1,
    });
  });

  it('falls back to the graph node key, then the kind, for the agent ref', () => {
    const [a, b] = liveSteps(
      [
        {
          steps: [
            {
              ...step('a', 'x', 'Coder', 'done', '10:00:00', '10:00:01'),
              input: {},
              graphNodeKey: 'implementation',
            },
            {
              ...step('b', 'x', 'Planner', 'done', '10:00:02', '10:00:03'),
              input: null,
              graphNodeKey: null,
            },
          ],
        },
      ],
      new Set(),
    );
    expect(a!.ref).toBe('implementation');
    expect(b!.ref).toBe('Planner');
  });

  it('keeps only the latest steps of a very long run', () => {
    const many = Array.from({ length: 70 }, (_, i) => ({
      ...step(`s${i}`, 'coder', 'Coder', 'done', null, null),
      startedAt: new Date(Date.UTC(2026, 0, 1, 10, i)),
    }));
    const steps = liveSteps([{ steps: many }], new Set());
    expect(steps).toHaveLength(60);
    expect(steps[0]!.attempt).toBe(11);
    expect(steps[59]!.attempt).toBe(70);
  });
});

describe('LiveService.snapshot', () => {
  it('summarises active runs with a trimmed event tail, spend, queue and schedule', async () => {
    const { svc } = setup();
    const snap = await svc.snapshot('web');
    expect(snap.active).toHaveLength(1);
    const lane = snap.active[0]!;
    expect(lane).toMatchObject({
      id: RUN,
      title: 'Add a dark mode toggle',
      trigger: 'manual',
      pr: { url: 'https://github.com/o/r/pull/7', number: 7 },
    });
    expect(lane.totalUsd).toBeCloseTo(0.75);
    expect(lane.events.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(JSON.stringify(lane.events)).not.toContain('# Plan');
    expect(lane.steps).toEqual([
      {
        id: 's1',
        ref: 'planner',
        kind: 'Planner',
        attempt: 1,
        status: 'done',
        startedAt: '2026-01-01T10:00:06.000Z',
        finishedAt: '2026-01-01T10:02:16.000Z',
        usd: 0.4,
      },
      {
        id: 's2',
        ref: 'coder',
        kind: 'Coder',
        attempt: 1,
        status: 'running',
        startedAt: '2026-01-01T10:02:20.000Z',
        finishedAt: null,
        usd: 0.35,
      },
    ]);
    expect(snap.recent[0]!.steps).toHaveLength(2);
    expect(snap.recent[0]).toMatchObject({ id: 'done-1', status: 'done' });
    expect(snap.queued).toEqual({
      total: 3,
      items: [{ id: 'i1', title: 'Write the docs', createdAt: '2026-01-01T09:00:00.000Z', issue: null }],
    });
    expect(snap.spend).toEqual({ todayUsd: 12.5, dailyCapUsd: 50 });
    expect(snap.schedule).toMatchObject({ enabled: true, cron: '0 8 * * 1-5' });
  });

  it('scopes every query to the tenant org', async () => {
    const { svc, tx } = setup();
    await svc.snapshot('web');
    for (const call of tx.dailyRun.findMany.mock.calls as any[]) {
      expect(call[0].where).toMatchObject({ organizationId: ORG_A, projectId: 'p-a' });
    }
    for (const call of tx.timelineEvent.findMany.mock.calls as any[]) {
      expect(call[0].where).toMatchObject({ organizationId: ORG_A });
    }
  });

  it('marks steps a runWhen condition skipped, with one lookup for every listed run', async () => {
    const { svc, tx } = setup();
    tx.timelineEvent.findMany.mockImplementation(async ({ where }: any) =>
      where.type === 'AGENT_STEP_SKIPPED' ? [{ agentStepId: 's2' }] : [],
    );
    const snap = await svc.snapshot('web');
    expect(snap.active[0]!.steps.find((s) => s.id === 's2')?.status).toBe('skipped');
    const skippedCalls = (tx.timelineEvent.findMany.mock.calls as any[]).filter(
      (c) => c[0].where.type === 'AGENT_STEP_SKIPPED',
    );
    expect(skippedCalls).toHaveLength(1);
    expect(skippedCalls[0][0]).toMatchObject({
      where: { organizationId: ORG_A, dailyRunId: { in: [RUN, 'done-1'] } },
      select: { agentStepId: true },
    });
  });

  it('selects only small step columns (no outputs or transcripts)', async () => {
    const { svc, tx } = setup();
    await svc.snapshot('web');
    const include = (tx.dailyRun.findMany.mock.calls as any[])[0][0].include;
    const cols = Object.keys(include.workflowRuns.select.steps.select).sort();
    expect(cols).toEqual([
      'agentKind',
      'finishedAt',
      'graphNodeKey',
      'id',
      'input',
      'startedAt',
      'status',
      'totalUsdEstimate',
    ]);
  });

  it("404s on a project slug that isn't in the tenant org", async () => {
    const { svc } = setup();
    await expect(svc.snapshot('other')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('never runs two queries at once on one transaction (#902)', async () => {
    const { tx } = setup();
    const { prisma, overlaps } = serialTxPrisma(tx as any);
    const svc = new LiveService(prisma, fakeTenant({ organizationId: ORG_A, role: 'viewer' }));
    const snap = await svc.snapshot('web');
    expect(snap.active[0]!.events.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(overlaps).toEqual([]);
  });
});

describe('LiveController.stream', () => {
  it('404s on an unknown project and never subscribes', async () => {
    const { svc, subscribe, elSvc } = setup();
    const ctrl = new LiveController(svc, elSvc);
    const res = fakeRes();
    await expect(ctrl.stream('other', { on: jest.fn() } as any, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(subscribe).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it("subscribes to the tenant project's channel and forwards trimmed events only", async () => {
    const { svc, subscribe, handlers, elSvc } = setup();
    const ctrl = new LiveController(svc, elSvc);
    const req = { on: jest.fn() } as any;
    const res = fakeRes();
    await ctrl.stream('web', req, res);
    expect(subscribe).toHaveBeenCalledWith('project:p-a', expect.any(Function));

    res.write.mockClear();
    handlers[0]!({
      id: 'ev1',
      organizationId: ORG_A,
      dailyRunId: RUN,
      type: 'PLAN_PROPOSED',
      payload: { planMarkdown: 'secret plan' },
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    handlers[0]!({ id: 'ev2', organizationId: ORG_A, dailyRunId: RUN, type: 'SLO_BREACHING' });
    handlers[0]!({ id: 'ev3', organizationId: ORG_B, dailyRunId: RUN, type: 'RUN_STARTED' });
    expect(res.write).toHaveBeenCalledTimes(1);
    const chunk = res.write.mock.calls[0][0] as string;
    expect(chunk).toContain('event: live');
    expect(chunk).toContain('"id":"ev1"');
    expect(chunk).not.toContain('secret plan');

    const onClose = req.on.mock.calls.find((c: any[]) => c[0] === 'close')?.[1];
    await onClose?.();
  });
});
