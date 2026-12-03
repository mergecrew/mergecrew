const getPullRequestSnapshots = jest.fn();
jest.mock('@mergecrew/adapters-vcs', () => ({
  getGitHubAppCredentials: jest.fn(() => null),
  createBoundGitHubProvider: jest.fn(() => ({ getPullRequestSnapshots })),
  pullRequestStateOf: (pr: { state: string; isDraft: boolean }) =>
    pr.state === 'open' && pr.isDraft ? 'draft' : pr.state,
}));

import { getGitHubAppCredentials } from '@mergecrew/adapters-vcs';
import { RunService, clearPrStateCache, planGoal, runListWhere } from './run.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

function makeService(
  rows: unknown[],
  opts: {
    spendByRun?: Array<{ runId: string; _sum: Record<string, unknown>; _count?: { _all: number } }>;
    searches?: Array<{ agentStepId: string; _count: { _all: number } }>;
    projectSpend?: { allTime: string; month: string };
    byStatus?: Array<{ status: string; _count: { _all: number } }>;
    plannerSteps?: unknown[];
  } = {},
) {
  const findMany = jest.fn(async (_args: any) => rows);
  const aggregate = jest.fn(async (args: any) => ({
    _sum: {
      usdEstimate: args.where.occurredAt ? (opts.projectSpend?.month ?? '0') : (opts.projectSpend?.allTime ?? '0'),
    },
  }));
  const groupBy = jest.fn(async () => opts.spendByRun ?? []);
  const stepFindMany = jest.fn(async () => opts.plannerSteps ?? []);
  const tx = {
    project: {
      findFirst: async () => ({
        id: 'p1',
        connectedRepo: {
          vcsProvider: 'github',
          installationId: '1',
          repoId: '2',
          repoFullName: 'acme/widgets',
          defaultBranch: 'main',
          basePrBranch: null,
          disabledAt: null,
        },
      }),
    },
    dailyRun: {
      findMany,
      count: jest.fn(async () => rows.length),
      groupBy: jest.fn(async () => opts.byStatus ?? []),
    },
    llmInvocation: { aggregate, groupBy },
    agentStep: { findMany: stepFindMany },
    toolCall: { groupBy: jest.fn(async () => opts.searches ?? []) },
  };
  const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  return {
    svc: new RunService(prisma, tenant, {} as any, {} as any, {} as any),
    findMany,
    aggregate,
    groupBy,
    stepFindMany,
  };
}

const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m));

const prRun = (id: string, prNumber: number) => ({
  id,
  status: 'done',
  startedAt: null,
  finishedAt: null,
  metadata: {},
  workflowRuns: [],
  changesets: [
    { title: 't', status: 'dev_deployed', prNumber, prUrl: `https://github.com/acme/widgets/pull/${prNumber}`, branch: 'b' },
  ],
  intentsPicked: [],
});

describe('RunService.list cost metrics', () => {
  beforeEach(() => {
    clearPrStateCache();
    (getGitHubAppCredentials as jest.Mock).mockReturnValue(null);
  });

  it('splits input by cache bucket per run, from the same rows as the cost column', async () => {
    const run = (id: string, stepId: string, prStatus?: string) => ({
      id,
      status: 'done',
      startedAt: null,
      finishedAt: null,
      metadata: {},
      workflowRuns: [{ steps: [{ id: stepId, agentKind: 'Coder', status: 'done', failureReason: null, startedAt: null }] }],
      changesets: prStatus
        ? [{ title: 't', status: prStatus, prNumber: 7, prUrl: 'https://github.com/acme/widgets/pull/7', branch: 'b' }]
        : [],
      intentsPicked: [],
    });
    const { svc } = makeService([run('cached', 's1', 'promoted'), run('cold', 's2'), run('idle', 's3')], {
      spendByRun: [
        {
          runId: 'cached',
          _sum: { usdEstimate: '0.900000', inputTokens: 10_000, cacheWriteTokens: 20_000, cacheReadTokens: 170_000, outputTokens: 4_000 },
          _count: { _all: 12 },
        },
        {
          runId: 'cold',
          _sum: { usdEstimate: '1.200000', inputTokens: 300_000, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 6_000 },
          _count: { _all: 9 },
        },
      ],
      searches: [{ agentStepId: 's1', _count: { _all: 3 } }],
    });
    const { items } = await svc.list('widgets', {});
    const [cached, cold, idle] = items;
    expect(cached!.totalUsdEstimate).toBeCloseTo(0.9);
    expect(cached!.cost).toMatchObject({
      totalUsd: cached!.totalUsdEstimate,
      calls: 12,
      input: { uncached: 10_000, cacheWrite: 20_000, cacheRead: 170_000, total: 200_000 },
      cacheHitShare: 0.85,
      webSearches: 3,
      mergedPrs: 1,
    });
    expect(cached!.cost.costPerMergedPrUsd).toBeCloseTo(0.9);
    expect(cold!.cost).toMatchObject({ calls: 9, cacheHitShare: 0, mergedPrs: 0, costPerMergedPrUsd: null });
    expect(idle!.cost).toMatchObject({ totalUsd: 0, calls: 0, cacheHitShare: null, webSearches: 0 });
  });
});

describe('RunService.list', () => {
  beforeEach(() => {
    clearPrStateCache();
    getPullRequestSnapshots.mockReset();
    // Default: no GitHub App, so PR states fall back to the changeset status.
    (getGitHubAppCredentials as jest.Mock).mockReturnValue(null);
  });

  it('reads PR state from GitHub once per page and caches it', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    getPullRequestSnapshots.mockResolvedValue(
      new Map([
        [31, { number: 31, state: 'merged', isDraft: false }],
        [32, { number: 32, state: 'open', isDraft: false }],
        [33, { number: 33, state: 'open', isDraft: true }],
      ]),
    );
    const { svc } = makeService([prRun('r1', 31), prRun('r2', 32), prRun('r3', 33)]);
    const first = await svc.list('widgets', {});
    expect(first.items.map((r) => r.outcome.text)).toEqual([
      'Opened PR #31 · merged',
      'Opened PR #32 · open',
      'Opened PR #33 · draft',
    ]);
    expect(getPullRequestSnapshots).toHaveBeenCalledTimes(1);
    expect(getPullRequestSnapshots.mock.calls[0][1]).toEqual([31, 32, 33]);
    // State only: no CI lookup for the runs list.
    expect(getPullRequestSnapshots.mock.calls[0][2]).toEqual({ withChecks: false });
    await svc.list('widgets', {});
    expect(getPullRequestSnapshots).toHaveBeenCalledTimes(1);
  });

  it('falls back to the recorded state when GitHub fails', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    getPullRequestSnapshots.mockRejectedValue(new Error('403'));
    const { svc } = makeService([prRun('r1', 31)]);
    const { items } = await svc.list('widgets', {});
    expect(items[0]!.prs[0]).toMatchObject({ state: null, label: 'deployed to dev' });
  });

  it('describes each run: title, outcome, PRs, issue, agents, duration, cost and trigger', async () => {
    const { svc, groupBy } = makeService(
      [
        {
          id: 'r1',
          status: 'done',
          startedAt: at(0),
          finishedAt: at(5),
          metadata: { manual: false },
          workflowRuns: [
            {
              steps: [
                { agentKind: 'Planner', status: 'done', failureReason: null, startedAt: at(0) },
                { agentKind: 'Coder', status: 'done', failureReason: null, startedAt: at(1) },
                { agentKind: 'Reviewer', status: 'done', failureReason: null, startedAt: at(3) },
                { agentKind: 'Coder', status: 'done', failureReason: null, startedAt: at(4) },
              ],
            },
          ],
          changesets: [
            {
              title: 'feat: add login',
              status: 'dev_deployed',
              prNumber: 31,
              prUrl: 'https://github.com/acme/widgets/pull/31',
              branch: 'mergecrew/r1',
            },
            { title: 'wip', status: 'proposed', prNumber: null, prUrl: null, branch: 'mergecrew/r1-b' },
          ],
          intentsPicked: [{ body: '[small] Add a login page\n\nFixes #12, details below', sourceKey: null }],
        },
        {
          id: 'r2',
          status: 'done',
          startedAt: at(10),
          finishedAt: null,
          metadata: { manual: true },
          workflowRuns: [
            {
              steps: [
                {
                  agentKind: 'Planner',
                  status: 'failed',
                  failureReason: 'org daily budget exhausted: spent $9.00 of $5.00',
                  startedAt: at(10),
                },
              ],
            },
          ],
          changesets: [],
          intentsPicked: [],
        },
      ],
      {
        spendByRun: [{ runId: 'r1', _sum: { usdEstimate: '1.250000' } }],
        projectSpend: { allTime: '12.5', month: '3.25' },
        byStatus: [
          { status: 'done', _count: { _all: 60 } },
          { status: 'failed', _count: { _all: 2 } },
        ],
        plannerSteps: [
          { output: { planMarkdown: '## Plan\n### Goal\nRestore the `/healthz` route.\n\n### Files' }, workflowRun: { dailyRunId: 'r2' } },
        ],
      },
    );
    const res = await svc.list('widgets', {});
    expect(res).toMatchObject({ total: 2, page: 1, pageSize: 30 });
    const [r1, r2] = res.items;
    expect(r1).toMatchObject({
      id: 'r1',
      title: 'Add a login page',
      titleSource: 'task',
      outcome: { tone: 'positive', text: 'Opened PR #31 · deployed to dev' },
      prs: [{ number: 31, url: 'https://github.com/acme/widgets/pull/31', state: null, label: 'deployed to dev' }],
      issue: { number: 12, url: 'https://github.com/acme/widgets/issues/12' },
      agents: [
        { name: 'Planner', steps: 1 },
        { name: 'Coder', steps: 2 },
        { name: 'Reviewer', steps: 1 },
      ],
      durationMs: 5 * 60_000,
      totalUsdEstimate: 1.25,
      prCount: 1,
      branch: 'mergecrew/r1',
      trigger: 'scheduled',
    });
    expect(r1).not.toHaveProperty('workflowRuns');
    expect(r1).not.toHaveProperty('intentsPicked');
    expect(r2).toMatchObject({
      title: 'Restore the `/healthz` route.',
      titleSource: 'plan',
      outcome: { tone: 'warning', text: 'Stopped: daily spend budget reached' },
      prs: [],
      issue: null,
      durationMs: null,
      totalUsdEstimate: 0,
      trigger: 'manual',
    });
    // One grouped spend query for the whole page, not one per run.
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect((groupBy.mock.calls[0] as any)[0].where.runId.in).toEqual(['r1', 'r2']);
  });

  it('reports spend for the whole project, not just the rows on this page', async () => {
    const { svc, aggregate } = makeService([], {
      projectSpend: { allTime: '202.599148', month: '150.5' },
      byStatus: [
        { status: 'done', _count: { _all: 64 } },
        { status: 'failed', _count: { _all: 2 } },
      ],
    });
    const { summary } = await svc.list('widgets', { limit: 5 });
    expect(summary).toMatchObject({
      runs: 66,
      byStatus: { done: 64, failed: 2 },
      spentAllTimeUsd: 202.599148,
      spentThisMonthUsd: 150.5,
    });
    // Both sums read llm_invocations for this org + project; the month one starts on the 1st (UTC).
    const calls = aggregate.mock.calls.map((c: any) => c[0].where);
    expect(calls).toContainEqual({ organizationId: ORG_ID, projectId: 'p1' });
    const month = calls.find((w: any) => w.occurredAt);
    expect(month.occurredAt.gte.toISOString()).toBe(summary.monthStart);
    expect(summary.monthStart).toMatch(/-01T00:00:00\.000Z$/);
  });

  it('pages with skip/take and clamps the page size', async () => {
    const { svc, findMany } = makeService([]);
    await svc.list('widgets', { limit: 25, page: 3 });
    expect(findMany.mock.calls[0]![0]).toMatchObject({ take: 25, skip: 50 });
    await svc.list('widgets', { limit: 5000, page: -1 });
    expect(findMany.mock.calls[1]![0]).toMatchObject({ take: 100, skip: 0 });
  });

  it('titles a run from the task saved on it, with its goal, before anything else', async () => {
    const { svc, stepFindMany } = makeService([
      {
        ...prRun('r1', 31),
        taskTitle: 'Add a CSV export',
        taskGoal: '## Why\n- finance asked for it\n- weekly',
        intentsPicked: [{ body: 'Some other task', sourceKey: null }],
      },
      { ...prRun('r2', 32), changesets: [], taskTitle: 'Fix the footer', taskGoal: null },
      { ...prRun('r3', 33), changesets: [], taskTitle: null, taskGoal: null },
    ]);
    const { items } = await svc.list('widgets', {});
    expect(items.map((r) => [r.title, r.titleSource, r.goal])).toEqual([
      ['Add a CSV export', 'task', 'Why finance asked for it weekly'],
      ['Fix the footer', 'task', null],
      [null, null, null],
    ]);
    // Only the run with no task and no change needs the plan lookup.
    expect((stepFindMany.mock.calls[0] as any)[0].where.workflowRun.dailyRunId.in).toEqual(['r3']);
  });

  it('filters by a known status and ignores unknown ones', async () => {
    const { svc, findMany } = makeService([]);
    await svc.list('widgets', { status: 'failed' });
    expect(findMany.mock.calls[0]![0].where).toMatchObject({ status: 'failed' });
    await svc.list('widgets', { status: 'bogus' });
    expect(findMany.mock.calls[1]![0].where).not.toHaveProperty('status');
  });
});

describe('runListWhere', () => {
  it('filters on having a PR', () => {
    expect(runListWhere('p1', { hasPr: true }).AND).toEqual([
      { changesets: { some: { prUrl: { not: null } } } },
    ]);
    expect(runListWhere('p1', { hasPr: false }).AND).toEqual([
      { changesets: { none: { prUrl: { not: null } } } },
    ]);
    expect(runListWhere('p1', {})).toEqual({ projectId: 'p1' });
  });

  it('searches task text and change titles, and PR numbers when the query is one', () => {
    const w = runListWhere('p1', { q: '  login  ' });
    expect(w.AND).toEqual([
      {
        OR: [
          { taskTitle: { contains: 'login', mode: 'insensitive' } },
          { taskGoal: { contains: 'login', mode: 'insensitive' } },
          { intentsPicked: { some: { body: { contains: 'login', mode: 'insensitive' } } } },
          { changesets: { some: { title: { contains: 'login', mode: 'insensitive' } } } },
        ],
      },
    ]);
    const byPr = runListWhere('p1', { q: '#31' });
    expect((byPr.AND as any)[0].OR).toContainEqual({ changesets: { some: { prNumber: 31 } } });
    expect(runListWhere('p1', { q: '   ' })).toEqual({ projectId: 'p1' });
  });
});

describe('planGoal', () => {
  it('reads the line under a Goal heading', () => {
    expect(planGoal('## Plan\n### Goal\nRestore the health route.\nMore.\n\n### Files')).toBe(
      'Restore the health route.',
    );
    expect(planGoal('# Plan\n\nNo goal section here.')).toBeNull();
  });
});
