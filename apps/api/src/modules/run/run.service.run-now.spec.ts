jest.mock('@mergecrew/adapters-vcs', () => ({
  getGitHubAppCredentials: jest.fn(() => null),
  createBoundGitHubProvider: jest.fn(),
}));

import { RunNotReadyError, ValidationError } from '@mergecrew/domain';
import { RunService } from './run.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

/** What the run readiness check reads besides the project: a checked-in runner and a usable LLM. */
function readyTables(org: { runsPausedAt: Date | null; runsPauseReason: string | null }, llm = true) {
  return {
    organization: { findUnique: async () => org },
    runnerAgent: { count: async () => 1 },
    llmProvider: {
      findMany: async () =>
        llm
          ? [
              {
                id: 'prov',
                kind: 'anthropic',
                endpoint: null,
                credentialCiphertext: new Uint8Array([1]),
                capabilityOverrides: { models: ['m'] },
              },
            ]
          : [],
    },
    llmProfile: { findMany: async () => (llm ? [{ preferenceOrder: ['prov/m'] }] : []) },
  };
}
const INTENT_ID = '00000000-0000-0000-0000-0000000000c1';

function makeService(intent: { id: string; body: string; status: string } | null) {
  const create = jest.fn(async (args: any) => ({ id: 'run-1', ...args.data }));
  const intentFindFirst = jest.fn(async (_args: any) => intent);
  const add = jest.fn(async () => undefined);
  const tx = {
    ...readyTables({ runsPausedAt: null, runsPauseReason: null }),
    project: {
      findFirst: async () => ({
        id: 'p1',
        demo: false,
        runsPausedAt: null,
        runsPauseReason: null,
        organization: { runsPausedAt: null, runsPauseReason: null },
        connectedRepo: { id: 'r1' },
        deployTargets: [{ kind: 'dev' }],
        lifecycles: [{ id: 'lc1' }],
      }),
    },
    runnerProfile: { findUnique: async () => ({ kind: 'agent' }) },
    organization: {
      findUnique: async () => ({
        runsPausedAt: null,
        runsPauseReason: null,
        monthlySpendCapUsd: null,
        monthlySpendCapDisabledAt: null,
        monthlySpendCapSetAt: null,
      }),
    },
    llmInvocation: { aggregate: async () => ({ _sum: { usdEstimate: 0 } }) },
    lifecycle: { findFirst: async () => ({ id: 'lc1' }) },
    intentInboxItem: { findFirst: intentFindFirst },
    dailyRun: { create },
  };
  const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID, userId: 'u1' }) } as any;
  const queue = {
    get: () => ({ add }),
    connectionHandle: () => ({
      multi: () => {
        const c = {
          incr: () => c,
          pexpire: () => c,
          exec: async () => [
            [null, 1],
            [null, 1],
          ],
        };
        return c;
      },
    }),
  } as any;
  return {
    svc: new RunService(prisma, tenant, queue, {} as any, {} as any),
    create,
    intentFindFirst,
    add,
  };
}

describe('RunService.runNow', () => {
  it('saves the task on the run when started on a queued task', async () => {
    const { svc, create, intentFindFirst, add } = makeService({
      id: INTENT_ID,
      body: '[small] Add a CSV export\n\nFinance asked for it.',
      status: 'queued',
    });
    const out = await svc.runNow('widgets', { intentId: INTENT_ID });
    expect(out).toEqual({ queued: true, projectId: 'p1', runId: 'run-1' });
    expect(intentFindFirst.mock.calls[0]![0].where).toEqual({ id: INTENT_ID, projectId: 'p1', organizationId: ORG_ID });
    expect(create.mock.calls[0]![0].data).toMatchObject({
      status: 'pending',
      metadata: { manual: true },
      taskTitle: 'Add a CSV export',
      taskGoal: 'Finance asked for it.',
      taskIntentId: INTENT_ID,
    });
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('starts a run without a task when none is given (the orchestrator records it)', async () => {
    const { svc, create, intentFindFirst } = makeService(null);
    await svc.runNow('widgets');
    expect(intentFindFirst).not.toHaveBeenCalled();
    expect(create.mock.calls[0]![0].data).not.toHaveProperty('taskTitle');
  });

  it('refuses a task that is not queued, not in the project, or not an id', async () => {
    const picked = makeService({ id: INTENT_ID, body: 'x', status: 'picked_up' });
    await expect(picked.svc.runNow('widgets', { intentId: INTENT_ID })).rejects.toThrow('A run already picked this task up.');
    expect(picked.create).not.toHaveBeenCalled();

    const missing = makeService(null);
    await expect(missing.svc.runNow('widgets', { intentId: INTENT_ID })).rejects.toBeInstanceOf(ValidationError);

    const bad = makeService(null);
    await expect(bad.svc.runNow('widgets', { intentId: 'not-a-uuid' })).rejects.toBeInstanceOf(ValidationError);
    expect(bad.intentFindFirst).not.toHaveBeenCalled();
  });
});

describe('RunService.runNow with options', () => {
  const T1 = '00000000-0000-4000-8000-0000000000d1';
  const T2 = '00000000-0000-4000-8000-0000000000d2';
  const T3 = '00000000-0000-4000-8000-0000000000d3';
  const QUEUE = [
    { id: T1, body: 'Add a CSV export', status: 'queued' },
    { id: T2, body: '[research] Compare queue libraries\n\nThroughput matters.', status: 'queued' },
    { id: T3, body: 'Fix the login redirect', status: 'queued' },
  ];

  function makeOptionsService(
    opts: {
      queue?: Array<{ id: string; body: string; status: string }>;
      parsed?: Record<string, unknown>;
      graphProfile?: string;
      projectPaused?: boolean;
      orgPaused?: boolean;
      llm?: boolean;
      spendLimitUsd?: number;
      monthToDateUsd?: number;
    } = {},
  ) {
    const queue = opts.queue ?? QUEUE;
    let n = 0;
    const create = jest.fn(async (args: any) => ({ id: `run-${++n}`, ...args.data }));
    const taskCreate = jest.fn(async (args: any) => ({ id: 'task-new', body: args.data.body }));
    const add = jest.fn(async (..._args: unknown[]) => undefined);
    const orgPause = { runsPausedAt: opts.orgPaused ? new Date() : null, runsPauseReason: null };
    const tx = {
      ...readyTables(orgPause, opts.llm ?? true),
      project: {
        findFirst: async () => ({
          id: 'p1',
          demo: false,
          lifecycles: [{ id: 'lc1' }],
          graphProfile: opts.graphProfile ?? 'careful',
          graphYaml: null,
          runsPausedAt: opts.projectPaused ? new Date() : null,
          runsPauseReason: opts.projectPaused ? 'tuning prompts' : null,
          organization: orgPause,
          connectedRepo: { id: 'r1' },
          deployTargets: [{ kind: 'dev' }],
        }),
      },
      runnerProfile: { findUnique: async () => ({ kind: 'agent' }) },
      // One org row for both checks: readiness reads the pause, the
      // spend limit reads the cap.
      organization: {
        findUnique: async () => ({
          ...orgPause,
          monthlySpendCapUsd: opts.spendLimitUsd ?? null,
          monthlySpendCapDisabledAt: null,
          // A limit the test sets stands for one an admin set.
          monthlySpendCapSetAt:
            opts.spendLimitUsd == null ? null : new Date('2026-12-01T00:00:00Z'),
        }),
      },
      llmInvocation: { aggregate: async () => ({ _sum: { usdEstimate: opts.monthToDateUsd ?? 0 } }) },
      lifecycle: {
        findFirst: async () => ({
          id: 'lc1',
          parsed: opts.parsed ?? {
            lifecycle: { workflows: [{ id: 'wf', agents: ['planner', 'coder'], out: [] }] },
            agents: {},
            budgetProfiles: { research: { run: { usd: 4 }, agents: {} } },
          },
        }),
      },
      intentInboxItem: {
        findFirst: async (args: any) => queue.find((q) => q.id === args.where.id) ?? null,
        findMany: async (args: any) =>
          queue
            .filter((q) => q.status === 'queued')
            .slice(0, args.take)
            .map(({ id, body }) => ({ id, body, createdAt: new Date() })),
        create: taskCreate,
      },
      dailyRun: { create },
    };
    const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
    const tenant = { require: () => ({ organizationId: ORG_ID, userId: 'u1' }) } as any;
    const queueSvc = {
      get: () => ({ add }),
      connectionHandle: () => ({
        multi: () => {
          const c = {
            incr: () => c,
            pexpire: () => c,
            exec: async () => [
              [null, 1],
              [null, 1],
            ],
          };
          return c;
        },
      }),
    } as any;
    return {
      svc: new RunService(prisma, tenant, queueSvc, {} as any, {} as any),
      create,
      taskCreate,
      add,
    };
  }

  it('one run per picked task, in order, as a batch; only the first is queued', async () => {
    const { svc, create, add } = makeOptionsService();
    const out = await svc.runNow('widgets', { intentIds: [T2, T1], usdCap: 1.5, budgetProfile: 'research' });
    expect(out).toMatchObject({ runId: 'run-1', runIds: ['run-1', 'run-2'] });
    const rows = create.mock.calls.map((c) => c[0].data);
    expect(rows.map((r) => r.taskIntentId)).toEqual([T2, T1]);
    expect(rows[0].taskTitle).toBe('Compare queue libraries');
    for (const [i, r] of rows.entries()) {
      expect(r.status).toBe('pending');
      expect(r.metadata).toMatchObject({
        manual: true,
        runOptions: { usdCap: 1.5, budgetProfile: 'research' },
        batch: { index: i + 1, total: 2 },
      });
    }
    expect(rows[0].metadata.batch.id).toBe(rows[1].metadata.batch.id);
    expect(rows[1].scheduledAt.getTime()).toBeGreaterThan(rows[0].scheduledAt.getTime());
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]![1]).toMatchObject({ runId: 'run-1' });
  });

  it('"next N" takes the oldest queued tasks; fewer when fewer are queued', async () => {
    const { svc, create } = makeOptionsService();
    await svc.runNow('widgets', { next: 2, planOnly: true });
    expect(create.mock.calls.map((c) => c[0].data.taskIntentId)).toEqual([T1, T2]);
    expect(create.mock.calls[0]![0].data.metadata).toMatchObject({ runOptions: { planOnly: true } });

    const few = makeOptionsService({ queue: [QUEUE[0]!] });
    const out = await few.svc.runNow('widgets', { next: 3 });
    expect(out.runIds).toEqual(['run-1']);
    // A single run is not a batch.
    expect(few.create.mock.calls[0]![0].data.metadata).not.toHaveProperty('batch');
  });

  it('an instruction with tasks is extra context on each run; the tasks are untouched', async () => {
    const { svc, create, taskCreate } = makeOptionsService();
    await svc.runNow('widgets', { next: 1, instruction: 'Only touch the export module.' });
    expect(taskCreate).not.toHaveBeenCalled();
    expect(create.mock.calls[0]![0].data).toMatchObject({
      taskIntentId: T1,
      metadata: { runOptions: { instruction: 'Only touch the export module.' } },
    });
  });

  it("an instruction with no task becomes the run's task", async () => {
    const { svc, create, taskCreate } = makeOptionsService({ queue: [] });
    const out = await svc.runNow('widgets', { next: 1, instruction: 'Bump the Node version in CI\n\nUse 22.' });
    expect(taskCreate.mock.calls[0]![0].data).toMatchObject({
      projectId: 'p1',
      submittedByUserId: 'u1',
      body: 'Bump the Node version in CI\n\nUse 22.',
    });
    expect(out).toMatchObject({ createdTaskId: 'task-new' });
    const row = create.mock.calls[0]![0].data;
    expect(row).toMatchObject({ taskIntentId: 'task-new', taskTitle: 'Bump the Node version in CI' });
    // Not repeated as an instruction: it is the task.
    expect(row.metadata.runOptions).toEqual({});
  });

  it('refuses "next N" with nothing queued and no instruction', async () => {
    const { svc, create } = makeOptionsService({ queue: [] });
    await expect(svc.runNow('widgets', { next: 1 })).rejects.toThrow('No tasks are queued');
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a budget profile the lifecycle does not define', async () => {
    const { svc, create } = makeOptionsService();
    await expect(svc.runNow('widgets', { next: 1, budgetProfile: 'huge' })).rejects.toThrow(
      'no budget profile named "huge"',
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses plan-only when the runs have no Planner or PM', async () => {
    const { svc, create } = makeOptionsService({
      graphProfile: 'fast',
      parsed: {
        lifecycle: { workflows: [{ id: 'wf', agents: ['builder'], out: [] }] },
        agents: { builder: { kind: 'Coder' } },
      },
    });
    await expect(svc.runNow('widgets', { next: 1, planOnly: true })).rejects.toThrow('needs a Planner or PM');
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a picked task that is no longer queued, before creating any run', async () => {
    const { svc, create } = makeOptionsService({
      queue: [QUEUE[0]!, { ...QUEUE[1]!, status: 'picked_up' }],
    });
    await expect(svc.runNow('widgets', { intentIds: [T1, T2] })).rejects.toThrow('A run already picked this task up.');
    expect(create).not.toHaveBeenCalled();
  });

  it('a paused project or org blocks it with the reason', async () => {
    const project = makeOptionsService({ projectPaused: true });
    await expect(project.svc.runNow('widgets', { next: 1 })).rejects.toThrow(
      'runs paused for this project: tuning prompts',
    );
    const org = makeOptionsService({ orgPaused: true });
    await expect(org.svc.runNow('widgets', { next: 1 })).rejects.toThrow('runs paused org-wide');
    expect(project.create).not.toHaveBeenCalled();
    expect(org.create).not.toHaveBeenCalled();
    expect(project.add).not.toHaveBeenCalled();
    expect(org.add).not.toHaveBeenCalled();
  });

  it('refuses with 409 RUN_NOT_READY and every blocker when no LLM provider is configured', async () => {
    const { svc, create, add } = makeOptionsService({ llm: false, projectPaused: true });
    const err = await svc.runNow('widgets', { next: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunNotReadyError);
    expect(err).toMatchObject({
      code: 'RUN_NOT_READY',
      httpStatus: 409,
      // The pause comes first; the missing LLM is still reported.
      message: 'runs paused for this project: tuning prompts',
      details: {
        status: 'paused',
        blockers: [
          expect.objectContaining({ code: 'runs_paused_project' }),
          expect.objectContaining({ code: 'llm_provider_missing', area: 'llm' }),
        ],
      },
    });
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('refuses to start once the org reached its monthly spend limit ($100 by default), and says why', async () => {
    const atDefault = makeOptionsService({ monthToDateUsd: 100 });
    const err = await atDefault.svc.runNow('widgets', { next: 1 }).catch((e: unknown) => e);
    // Through the shared readiness check: a 409 with the spend-limit blocker.
    expect(err).toBeInstanceOf(RunNotReadyError);
    expect(err).toMatchObject({
      httpStatus: 409,
      message: expect.stringMatching(/reached its monthly spend limit \(\$100\.00 spent of \$100\.00 this month\)/),
      details: { blockers: [expect.objectContaining({ code: 'spend_limit_reached', area: 'spend', scope: 'org' })] },
    });
    expect(atDefault.create).not.toHaveBeenCalled();
    const opts = await atDefault.svc.runNowOptions('widgets');
    expect(opts.blockedReason).toMatch(/monthly spend limit/);
    expect(opts.blockers).toEqual([expect.objectContaining({ code: 'spend_limit_reached' })]);

    // Under the limit, or a higher limit the org set: runs start.
    const under = makeOptionsService({ monthToDateUsd: 99.5 });
    await expect(under.svc.runNow('widgets', { next: 1 })).resolves.toBeDefined();
    const raised = makeOptionsService({ monthToDateUsd: 150, spendLimitUsd: 300 });
    await expect(raised.svc.runNow('widgets', { next: 1 })).resolves.toBeDefined();
  });

  it('the dialog options list the queue, profiles, plan-only support and the pause reason', async () => {
    const { svc } = makeOptionsService({ projectPaused: true });
    const opts = await svc.runNowOptions('widgets');
    expect(opts.blockedReason).toBe('runs paused for this project: tuning prompts');
    expect(opts.blockers.map((b) => b.code)).toEqual(['runs_paused_project']);
    expect(opts.queued.map((q) => q.title)).toEqual([
      'Add a CSV export',
      'Compare queue libraries',
      'Fix the login redirect',
    ]);
    expect(opts.queued[1]).toMatchObject({ budgetTag: 'research' });
    expect(opts.budgetProfiles).toEqual([{ name: 'research', runUsd: 4, runTokens: null }]);
    expect(opts.planOnly).toEqual({ supported: true, agentKind: 'Planner' });
    expect(opts.limits.maxRuns).toBe(5);
  });
});
