jest.mock('@mergecrew/db', () => ({ withTenant: jest.fn(), withSystem: jest.fn(), getPrisma: jest.fn() }));

import { NotFoundError } from '@mergecrew/domain';
import { LiveService, liveIssue, runTitle, toLiveEvent } from '../src/modules/run/live.service';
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
    workflowRuns: [{ steps: [{ totalUsdEstimate: '0.40' }, { totalUsdEstimate: '0.35' }] }],
    changesets: [{ title: 'feat: add a thing', prUrl: 'https://github.com/o/r/pull/7', prNumber: 7 }],
    intentsPicked: [{ body: '[small] Add a dark mode toggle\n\nMore detail here.' }],
    ...overrides,
  };
}

function setup() {
  const dailyRunFindMany = jest.fn(async ({ where }: any) =>
    where.status.in.includes('running') ? [run()] : [run({ id: 'done-1', status: 'done' })],
  );
  const eventFindMany = jest.fn(async () => [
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
  ]);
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
