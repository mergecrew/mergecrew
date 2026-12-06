jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn((r: { defaultBranch: string }) => r.defaultBranch),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({ GitHubProvider: jest.fn(), getGitHubAppCredentials: jest.fn() }));
const gh = {
  getPullRequestSnapshots: jest.fn(),
  getPullRequestDetail: jest.fn(),
};
jest.mock('../../common/github-providers', () => ({
  githubProviderForOrg: jest.fn(() => gh),
  sharedGithubProviderForOrg: jest.fn(() => gh),
}));

import { getGitHubAppCredentials } from '@mergecrew/adapters-vcs';
import { ChangesetService, resetChangesetPrCaches } from './changeset.service';
import type { EventlogService } from '../../common/eventlog.service';
import { ORG_A, fakePrisma, fakeTenant, matches } from '../../../test/helpers';

// The changeset list + detail pages link to the GitHub PR (and any revert
// PR), so both endpoints must keep returning the PR fields. Guards against
// a future `select` narrowing them away.
const PR_FIELDS = {
  branch: 'mergecrew/cba0d8b4',
  prNumber: 2,
  prUrl: 'https://github.com/acme/web/pull/2',
  revertPrNumber: 3,
  revertPrUrl: 'https://github.com/acme/web/pull/3',
  dropRevertPrUrl: 'https://github.com/acme/web/pull/4',
};

const STEPS = [
  {
    id: 's1',
    workflowRunId: 'wr-1',
    agentKind: 'Planner',
    graphNodeKey: 'planner',
    status: 'done',
    attempt: 1,
    startedAt: new Date('2026-01-01T10:00:00Z'),
    finishedAt: new Date('2026-01-01T10:01:00Z'),
    totalUsdEstimate: '1.50',
    output: { planMarkdown: '# Plan\n\nAdd a dark mode toggle to settings.\n\n## Files to touch\n- `a.ts`' },
    failureReason: null,
    workflowRun: { dailyRunId: 'run-1' },
  },
  {
    id: 's2',
    workflowRunId: 'wr-1',
    agentKind: 'Coder',
    graphNodeKey: 'coder',
    status: 'done',
    attempt: 1,
    startedAt: new Date('2026-01-01T10:01:00Z'),
    finishedAt: new Date('2026-01-01T10:03:00Z'),
    totalUsdEstimate: '0.75',
    output: 'I added the `DarkModeToggle` and committed it (`abc1234`). Tests were not run.',
    failureReason: null,
    workflowRun: { dailyRunId: 'run-1' },
  },
  {
    id: 's3',
    workflowRunId: 'wr-1',
    agentKind: 'Reviewer',
    graphNodeKey: 'reviewer',
    status: 'done',
    attempt: 1,
    startedAt: new Date('2026-01-01T10:03:00Z'),
    finishedAt: new Date('2026-01-01T10:04:00Z'),
    totalUsdEstimate: '0.25',
    output: { verdict: 'request_changes', reasoning: 'Missing a test.', requestedChanges: ['Add a test.'] },
    failureReason: null,
    workflowRun: { dailyRunId: 'run-1' },
  },
];

function setup(opts: { steps?: typeof STEPS; intents?: boolean } = {}) {
  const steps = opts.steps ?? STEPS;
  const row = {
    id: 'cs-a',
    organizationId: ORG_A,
    projectId: 'p-a',
    dailyRunId: 'run-1',
    workflowRunId: 'wr-1',
    title: 'feat: dark mode',
    whyParagraph: null,
    status: 'pr_open',
    isDryRun: false,
    droppedAt: null,
    estimatedUsd: '0',
    riskScoreBreakdown: { filesChanged: 2, linesChanged: 40, sensitiveHits: [] },
    project: { slug: 'web', organizationId: ORG_A, deletedAt: null },
    ...PR_FIELDS,
  };
  const intent = { pickedUpRunId: 'run-1', body: 'Add a dark mode toggle\n\nUsers asked for it.' };
  const tx = {
    project: {
      findFirst: jest.fn(async ({ where }: any) =>
        matches({ id: 'p-a', slug: 'web', organizationId: ORG_A }, where)
          ? { id: 'p-a', slug: 'web', organizationId: ORG_A }
          : null,
      ),
    },
    changeset: {
      findFirst: jest.fn(async ({ where }: any) => (matches(row, where) ? row : null)),
      findMany: jest.fn(async ({ where }: any) => (matches(row, where) ? [row] : [])),
    },
    timelineEvent: {
      findFirst: jest.fn(async () => ({
        payload: { verdict: 'request_changes', flippedToReady: false },
        occurredAt: new Date('2026-01-01T10:04:00Z'),
      })),
      findMany: jest.fn(async ({ where }: any) =>
        where.type === 'CHANGESET_REVIEW_POSTED'
          ? [{ changesetId: 'cs-a', payload: { verdict: 'request_changes' } }]
          : [
              {
                type: 'CHANGESET_OPENED',
                occurredAt: new Date('2026-01-01T10:03:05Z'),
                payload: { prNumber: 2, prUrl: PR_FIELDS.prUrl },
              },
            ],
      ),
    },
    agentStep: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where.status === 'done' && where.OR) return steps.filter((s) => s.graphNodeKey === 'coder').slice(0, 1);
        return steps;
      }),
    },
    intentInboxItem: {
      findMany: jest.fn(async () => (opts.intents === false ? [] : [intent])),
      findFirst: jest.fn(async () => (opts.intents === false ? null : intent)),
    },
    dailyRun: {
      findFirst: jest.fn(async () => ({
        id: 'run-1',
        status: 'completed',
        startedAt: new Date('2026-01-01T10:00:00Z'),
        finishedAt: new Date('2026-01-01T10:04:00Z'),
        scheduledAt: new Date('2026-01-01T10:00:00Z'),
      })),
    },
    connectedRepo: {
      findUnique: jest.fn(async () => ({
        installationId: '1',
        repoId: '9',
        repoFullName: 'acme/web',
        defaultBranch: 'main',
        vcsProvider: 'github',
        disabledAt: null,
      })),
    },
  };
  const svc = new ChangesetService(
    fakePrisma(tx),
    fakeTenant({ organizationId: ORG_A, role: 'viewer' }),
    {} as unknown as EventlogService,
  );
  return { svc, tx };
}

beforeEach(() => {
  resetChangesetPrCaches();
  (getGitHubAppCredentials as jest.Mock).mockReturnValue(undefined);
  gh.getPullRequestSnapshots.mockReset();
  gh.getPullRequestDetail.mockReset();
});

describe('ChangesetService PR fields', () => {
  it('detail response carries the PR, branch and revert PR links', async () => {
    const { svc, tx } = setup();
    const cs = await svc.get('cs-a', 'web');
    expect(cs).toMatchObject(PR_FIELDS);
    expect(tx.changeset.findFirst.mock.calls[0]![0].select).toBeUndefined();
  });

  it('list rows carry the PR number, URL and branch', async () => {
    const { svc, tx } = setup();
    const { items } = await svc.list('web', {});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject(PR_FIELDS);
    expect(tx.changeset.findMany.mock.calls[0]![0].select).toBeUndefined();
  });
});

describe('ChangesetService list summaries', () => {
  it('explains each row from stored data when GitHub is not configured', async () => {
    const { svc } = setup();
    const {
      items: [row],
    } = await svc.list('web', {});
    expect(row).toMatchObject({
      summary: 'I added the DarkModeToggle and committed it (abc1234).',
      taskHeadline: 'Add a dark mode toggle',
      costUsd: 2.5,
      filesChanged: 2,
      linesChanged: 40,
      additions: null,
      deletions: null,
      reviewVerdict: 'request_changes',
      pr: null,
      displayStatus: 'changes_requested',
    });
  });

  it('pages: 50 rows by default, limit capped to 200, 1-based page', async () => {
    const { svc, tx } = setup();
    const pageOf = () =>
      tx.changeset.findMany.mock.calls.filter((c: any[]) => !c[0].select).pop()![0];
    const first = await svc.list('web', {});
    expect(pageOf()).toMatchObject({ take: 50, skip: 0 });
    expect(first).toMatchObject({ total: 1, page: 1, pageSize: 50 });
    await svc.list('web', { limit: 5, page: 3 });
    expect(pageOf()).toMatchObject({ take: 5, skip: 10 });
    await svc.list('web', { limit: 10_000 });
    expect(pageOf().take).toBe(200);
  });

  it('counts every match by display status, not just the page', async () => {
    const { svc } = setup();
    const res = await svc.list('web', { limit: 1 });
    expect(res.total).toBe(1);
    expect(res.counts).toEqual({ changes_requested: 1 });
  });

  it('uses live PR state, size and CI when GitHub answers', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    gh.getPullRequestSnapshots.mockResolvedValue(
      new Map([
        [
          2,
          {
            number: 2,
            title: 'feat: dark mode',
            url: PR_FIELDS.prUrl,
            state: 'merged',
            isDraft: false,
            createdAt: '2026-01-01T10:03:05Z',
            mergedAt: '2026-01-02T09:00:00Z',
            closedAt: '2026-01-02T09:00:00Z',
            headBranch: PR_FIELDS.branch,
            baseBranch: 'main',
            headSha: 'abc1234',
            additions: 30,
            deletions: 4,
            changedFiles: 3,
            ci: { state: 'passing', checks: [] },
          },
        ],
      ]),
    );
    const { svc } = setup();
    const {
      items: [row],
    } = await svc.list('web', {});
    expect(gh.getPullRequestSnapshots).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullName: 'acme/web' }),
      [2],
    );
    expect(row).toMatchObject({
      filesChanged: 3,
      additions: 30,
      deletions: 4,
      displayStatus: 'merged',
      pr: { state: 'merged', ciState: 'passing', mergedAt: '2026-01-02T09:00:00Z' },
    });
  });

  it('falls back to stored data when GitHub fails', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    gh.getPullRequestSnapshots.mockRejectedValue(new Error('boom'));
    const { svc } = setup();
    const {
      items: [row],
    } = await svc.list('web', {});
    expect(row).toMatchObject({ pr: null, displayStatus: 'changes_requested', filesChanged: 2 });
  });
});

describe('ChangesetService live PR cache', () => {
  const snapshot = {
    number: 2,
    title: 'feat: dark mode',
    url: PR_FIELDS.prUrl,
    state: 'open',
    isDraft: false,
    createdAt: null,
    mergedAt: null,
    closedAt: null,
    headBranch: PR_FIELDS.branch,
    baseBranch: 'main',
    headSha: 'abc1234',
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    ci: { state: 'passing', checks: [] },
  };

  it('outlives the request-scoped service: a second request does not ask GitHub again', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    gh.getPullRequestSnapshots.mockResolvedValue(new Map([[2, snapshot]]));
    await setup().svc.list('web', {});
    const {
      items: [row],
    } = await setup().svc.list('web', {});
    expect(gh.getPullRequestSnapshots).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ pr: { state: 'open', ciState: 'passing' } });
  });

  it('does not wait on a slow GitHub: answers from stored data, then the cache fills', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    let answer!: (v: Map<number, unknown>) => void;
    gh.getPullRequestSnapshots.mockReturnValue(new Promise((r) => (answer = r)));
    const started = Date.now();
    const {
      items: [cold],
    } = await setup().svc.list('web', {});
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(cold).toMatchObject({ pr: null, displayStatus: 'changes_requested' });
    answer(new Map([[2, snapshot]]));
    await new Promise((r) => setImmediate(r));
    const {
      items: [warm],
    } = await setup().svc.list('web', {});
    expect(warm).toMatchObject({ pr: { state: 'open' } });
    expect(gh.getPullRequestSnapshots).toHaveBeenCalledTimes(1);
  });

  it('caches the PR detail across requests', async () => {
    (getGitHubAppCredentials as jest.Mock).mockReturnValue({ appId: '1', privateKey: 'k' });
    gh.getPullRequestDetail.mockResolvedValue({ ...snapshot, body: 'hi', commits: [], files: [] });
    await setup().svc.get('cs-a', 'web');
    const cs: any = await setup().svc.get('cs-a', 'web');
    expect(gh.getPullRequestDetail).toHaveBeenCalledTimes(1);
    expect(cs.prUnavailable).toBe(false);
    expect(cs.prBody).toBe('hi');
  });
});

describe('ChangesetService detail story', () => {
  it('tells what was asked, what changed and how it went', async () => {
    const { svc } = setup();
    const cs: any = await svc.get('cs-a', 'web');
    expect(cs.task).toBe('Add a dark mode toggle\n\nUsers asked for it.');
    expect(cs.plan).toContain('Add a dark mode toggle to settings.');
    expect(cs.coderReport).toContain('DarkModeToggle');
    expect(cs.summary).toBe('I added the DarkModeToggle and committed it (abc1234).');
    expect(cs.costUsd).toBe(2.5);
    expect(cs.costByAgent).toEqual([
      { agent: 'Planner', usd: 1.5, steps: 1 },
      { agent: 'Coder', usd: 0.75, steps: 1 },
      { agent: 'Reviewer', usd: 0.25, steps: 1 },
    ]);
    expect(cs.timeline.map((e: any) => e.kind)).toEqual(['planned', 'coded', 'pr_opened', 'reviewed']);
    expect(cs.timeline[3]).toMatchObject({ verdict: 'request_changes', requestedChanges: ['Add a test.'] });
    expect(cs.runs).toEqual([expect.objectContaining({ id: 'run-1', workflowRunId: 'wr-1' })]);
    expect(cs.displayStatus).toBe('changes_requested');
    // No GitHub App: the page says the live PR couldn't be read.
    expect(cs.prUnavailable).toBe(true);
    expect(cs.files).toEqual([]);
  });

  it('renders an old changeset with no steps, task or PR data', async () => {
    const { svc } = setup({ steps: [], intents: false });
    const cs: any = await svc.get('cs-a', 'web');
    expect(cs.task).toBeNull();
    expect(cs.plan).toBeNull();
    expect(cs.summary).toBeNull();
    expect(cs.costUsd).toBe(0);
    expect(cs.costByAgent).toEqual([]);
    expect(cs.timeline.map((e: any) => e.kind)).toEqual(['pr_opened']);
  });
});
