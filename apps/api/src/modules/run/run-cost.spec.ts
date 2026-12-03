jest.mock('@mergecrew/adapters-vcs', () => ({
  getGitHubAppCredentials: jest.fn(() => null),
  createBoundGitHubProvider: jest.fn(),
  pullRequestStateOf: jest.fn(),
}));

import {
  ZERO_USAGE,
  costByStep,
  costSummary,
  efficiencySummary,
  mergedPrCount,
  usageFromGroup,
  type UsageTotals,
} from './run-cost';
import { RunService, clearPrStateCache } from './run.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

/** Synthetic usage rows, priced like Sonnet 5.5: $2 in, $10 out, $0.20 cache read, $2.50 cache write per MTok. */
function call(u: { input?: number; write?: number; read?: number; output?: number; searches?: number }): UsageTotals {
  const input = u.input ?? 0;
  const write = u.write ?? 0;
  const read = u.read ?? 0;
  const output = u.output ?? 0;
  const usd = (input * 2 + write * 2.5 + read * 0.2 + output * 10) / 1_000_000 + (u.searches ?? 0) * 0.01;
  return { usd, calls: 1, inputTokens: input, cacheWriteTokens: write, cacheReadTokens: read, outputTokens: output };
}

function sum(rows: UsageTotals[]): UsageTotals {
  return rows.reduce(
    (a, b) => ({
      usd: a.usd + b.usd,
      calls: a.calls + b.calls,
      inputTokens: a.inputTokens + b.inputTokens,
      cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
      cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
      outputTokens: a.outputTokens + b.outputTokens,
    }),
    ZERO_USAGE,
  );
}

// A cache-read-heavy agent loop: the first call writes the prefix, the
// next ones read it back.
const cachedLoop = [
  call({ input: 2_000, write: 40_000, output: 1_000 }),
  call({ input: 1_500, read: 40_000, output: 800 }),
  call({ input: 1_500, read: 41_500, output: 800 }),
  call({ input: 1_000, read: 43_000, output: 600, searches: 2 }),
];
// The same work without caching.
const coldLoop = [
  call({ input: 42_000, output: 1_000 }),
  call({ input: 43_500, output: 800 }),
  call({ input: 45_000, output: 800 }),
  call({ input: 46_000, output: 600 }),
];

describe('costSummary', () => {
  it('splits input into uncached / cache write / cache read and computes the hit share', () => {
    const s = costSummary(sum(cachedLoop), { webSearches: 2, mergedPrs: 1 });
    expect(s.input).toEqual({ uncached: 6_000, cacheWrite: 40_000, cacheRead: 124_500, total: 170_500 });
    expect(s.cacheHitShare).toBeCloseTo(124_500 / 170_500, 10);
    expect(s.calls).toBe(4);
    expect(s.outputTokens).toBe(3_200);
    expect(s.webSearches).toBe(2);
    expect(s.webSearchUsd).toBeCloseTo(0.02, 10);
    expect(s.costPerMergedPrUsd).toBeCloseTo(s.totalUsd, 10);
    // The cache makes the same work cheaper.
    expect(s.totalUsd).toBeLessThan(costSummary(sum(coldLoop)).totalUsd);
  });

  it('a cache-free run has a 0 hit share; a run with no calls has none', () => {
    const cold = costSummary(sum(coldLoop));
    expect(cold.cacheHitShare).toBe(0);
    expect(cold.input.cacheWrite + cold.input.cacheRead).toBe(0);
    expect(cold.costPerMergedPrUsd).toBeNull();
    const idle = costSummary(ZERO_USAGE);
    expect(idle).toMatchObject({ totalUsd: 0, calls: 0, cacheHitShare: null, costPerMergedPrUsd: null });
  });

  it('reads a grouped Prisma row (Decimal strings, missing sums)', () => {
    expect(
      usageFromGroup({
        _sum: { usdEstimate: '1.500000', inputTokens: 10, cacheReadTokens: null, cacheWriteTokens: 5, outputTokens: 3 },
        _count: { _all: 2 },
      }),
    ).toEqual({ usd: 1.5, calls: 2, inputTokens: 10, cacheWriteTokens: 5, cacheReadTokens: 0, outputTokens: 3 });
  });
});

describe('costByStep', () => {
  const steps = [
    { id: 'p', agentKind: 'Planner', status: 'done', input: { agentRef: 'planner' } },
    { id: 'c1', agentKind: 'Coder', status: 'done', input: { agentRef: 'coder' } },
    { id: 'r', agentKind: 'Reviewer', status: 'done', input: { agentRef: 'reviewer' } },
    { id: 'c2', agentKind: 'Coder', status: 'done', input: { agentRef: 'coder' } },
    { id: 'skipped', agentKind: 'Reviewer', status: 'done', input: { agentRef: 'docs_checker' } },
  ];
  const byStep = new Map<string, UsageTotals>([
    ['p', sum(cachedLoop.slice(0, 2))],
    ['c1', sum(coldLoop)],
    ['r', sum(cachedLoop.slice(2))],
    ['c2', sum(cachedLoop)],
  ]);

  it('lists every step and adds up per agent to the run total', () => {
    const { steps: s, agents } = costByStep(steps, byStep, new Map([['r', 2]]));
    expect(s.map((x) => [x.stepId, x.agentRef, x.calls])).toEqual([
      ['p', 'planner', 2],
      ['c1', 'coder', 4],
      ['r', 'reviewer', 2],
      ['c2', 'coder', 4],
      ['skipped', 'docs_checker', 0],
    ]);
    const coder = agents.find((a) => a.agent === 'coder')!;
    expect(coder).toMatchObject({ agentKind: 'Coder', steps: 2, calls: 8 });
    // Two coder steps: one cold, one cached; the share is over both.
    expect(coder.cacheHitShare).toBeCloseTo(124_500 / (170_500 + 176_500), 10);
    expect(agents.find((a) => a.agent === 'reviewer')!.webSearches).toBe(2);
    const total = sum([...byStep.values()]).usd;
    expect(agents.reduce((a, x) => a + x.totalUsd, 0)).toBeCloseTo(total, 10);
    // Highest cost first.
    expect(agents[0]!.agent).toBe('coder');
  });

  it('keeps usage of a step it does not know in "other", so totals still reconcile', () => {
    const { agents } = costByStep(steps.slice(0, 1), new Map([['p', sum(cachedLoop)], ['gone', sum(coldLoop)]]), new Map());
    expect(agents.map((a) => a.agent).sort()).toEqual(['other', 'planner']);
    expect(agents.reduce((a, x) => a + x.totalUsd, 0)).toBeCloseTo(sum([...cachedLoop, ...coldLoop]).usd, 10);
  });
});

describe('efficiencySummary', () => {
  it('uses ratios of sums over every run, including runs that merged nothing', () => {
    const runs = [
      { usage: sum(cachedLoop), webSearches: 2, mergedPrs: 1 },
      { usage: sum(coldLoop), webSearches: 0, mergedPrs: 0 },
      { usage: ZERO_USAGE, webSearches: 0, mergedPrs: 0 },
    ];
    const e = efficiencySummary(runs);
    const total = sum(cachedLoop).usd + sum(coldLoop).usd;
    expect(e.runs).toBe(3);
    expect(e.totalUsd).toBeCloseTo(total, 10);
    expect(e.avgCostPerRunUsd).toBeCloseTo(total / 3, 10);
    expect(e.mergedPrs).toBe(1);
    expect(e.runsWithMergedPr).toBe(1);
    expect(e.costPerMergedPrUsd).toBeCloseTo(total, 10);
    expect(e.cacheHitShare).toBeCloseTo(124_500 / (170_500 + 176_500), 10);
    expect(e.webSearches).toBe(2);
  });

  it('is empty-safe', () => {
    expect(efficiencySummary([])).toMatchObject({
      runs: 0,
      totalUsd: 0,
      avgCostPerRunUsd: null,
      costPerMergedPrUsd: null,
      cacheHitShare: null,
    });
  });
});

describe('mergedPrCount', () => {
  it("uses GitHub's state when known, else what mergecrew recorded", () => {
    expect(
      mergedPrCount([
        { state: 'merged' },
        { state: 'open', changesetStatus: 'promoted' },
        { state: null, changesetStatus: 'promoted' },
        { state: null, changesetStatus: 'rolled_back' },
        { state: null, changesetStatus: 'pr_open' },
      ]),
    ).toBe(3);
  });
});

describe('RunService.cost and efficiency', () => {
  beforeEach(() => clearPrStateCache());

  function makeService() {
    const g = (stepId: string | null, u: UsageTotals) => ({
      agentStepId: stepId,
      runId: 'run-1',
      _sum: {
        usdEstimate: u.usd.toFixed(6),
        inputTokens: u.inputTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        cacheReadTokens: u.cacheReadTokens,
        outputTokens: u.outputTokens,
      },
      _count: { _all: u.calls },
    });
    const tx = {
      dailyRun: {
        findFirst: async () => ({ id: 'run-1', projectId: 'p1', organizationId: ORG_ID }),
        findMany: async () => [
          {
            id: 'run-1',
            projectId: 'p1',
            scheduledAt: new Date('2026-12-01T00:00:00Z'),
            changesets: [{ status: 'promoted', prNumber: 4, prUrl: 'https://github.com/acme/widgets/pull/4' }],
            workflowRuns: [{ steps: [{ id: 'p' }, { id: 'c' }] }],
            project: { connectedRepo: null },
          },
        ],
      },
      project: { findFirst: async () => ({ id: 'p1' }) },
      agentStep: {
        findMany: async () => [
          { id: 'p', agentKind: 'Planner', status: 'done', input: { agentRef: 'planner' } },
          { id: 'c', agentKind: 'Coder', status: 'done', input: { agentRef: 'coder' } },
        ],
      },
      llmInvocation: {
        groupBy: async (args: any) =>
          args.by[0] === 'agentStepId'
            ? [g('p', sum(cachedLoop.slice(0, 2))), g('c', sum(cachedLoop.slice(2)))]
            : [g(null, sum(cachedLoop))],
      },
      toolCall: { groupBy: async () => [{ agentStepId: 'c', _count: { _all: 2 } }] },
      changeset: {
        findMany: async () => [{ status: 'promoted', prNumber: 4, prUrl: 'https://github.com/acme/widgets/pull/4' }],
      },
      connectedRepo: { findFirst: async () => null },
    };
    const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
    const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
    return new RunService(prisma, tenant, {} as any, {} as any, {} as any);
  }

  it('run cost: totals, per agent, merged PRs; per-agent costs add up to the total', async () => {
    const c = await makeService().cost('run-1', 'widgets');
    expect(c.totalUsd).toBeCloseTo(sum(cachedLoop).usd, 6);
    expect(c).toMatchObject({ calls: 4, webSearches: 2, mergedPrs: 1 });
    expect(c.input).toEqual({ uncached: 6_000, cacheWrite: 40_000, cacheRead: 124_500, total: 170_500 });
    expect(c.agents.map((a) => a.agent).sort()).toEqual(['coder', 'planner']);
    expect(c.agents.reduce((a, x) => a + x.totalUsd, 0)).toBeCloseTo(c.totalUsd, 6);
    expect(c.costPerMergedPrUsd).toBeCloseTo(c.totalUsd, 6);
  });

  it('efficiency over the last runs', async () => {
    const e = await makeService().efficiency({ projectSlug: 'widgets', last: 500 });
    expect(e).toMatchObject({ runs: 1, requested: 100, mergedPrs: 1, webSearches: 2, since: '2026-12-01T00:00:00.000Z' });
    expect(e.avgCostPerRunUsd).toBeCloseTo(sum(cachedLoop).usd, 6);
    expect(e.cacheHitShare).toBeCloseTo(124_500 / 170_500, 6);
  });
});
