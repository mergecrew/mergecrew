jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  Prisma: { JsonNull: null },
  effectiveBaseBranch: jest.fn((r: { defaultBranch: string }) => r.defaultBranch),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({}));
const execaMock = jest.fn(async (..._args: unknown[]) => ({ stdout: 'abc1234def' }));
jest.mock('execa', () => ({ execa: (...args: unknown[]) => execaMock(...args) }));
const vcs = {
  getMergedPullRequest: jest.fn(async (_ref: unknown, n: number) => ({
    number: n,
    mergeCommitSha: `sha${n}`,
    mergedAt: `2026-01-0${n}T00:00:00Z`,
    isMergeCommit: false,
  })),
  cloneIntoWorkspace: jest.fn(async () => undefined),
  createBranch: jest.fn(async () => undefined),
  push: jest.fn(async () => undefined),
  dispatchWorkflow: jest.fn(async () => undefined),
};
jest.mock('../../common/github-providers', () => ({ githubProviderForOrg: jest.fn(() => vcs) }));

import { PromoteService, alreadyShipped } from './promote.service';
import type { EventlogService } from '../../common/eventlog.service';
import { ORG_A, USER_A, fakePrisma, fakeTenant, matches } from '../../../test/helpers';

// Build release is the one promotion path: a completed run must mark its
// changesets `promoted` (so Roll back is offered), stamp lastPromoteRunId
// (so Ready to promote drops them) and emit CHANGESET_PROMOTED once each.

type Row = Record<string, any>;

function setup(opts: { kind: string; changesets: Row[] }) {
  const changesets = opts.changesets.map((c) => ({ ...c }));
  const runs: Row[] = [];
  const pick = (where: Row) => changesets.filter((c) => matches(c, where));
  const tx = {
    project: {
      findFirst: jest.fn(async () => ({
        id: 'p-1',
        organizationId: ORG_A,
        connectedRepo: {
          installationId: 'inst-1',
          repoId: null,
          repoFullName: 'acme/web',
          defaultBranch: 'main',
        },
        promotionStrategy: {
          kind: opts.kind,
          releaseBranch: 'production',
          workflowFilename: 'deploy.yml',
          envInputKey: null,
          envInputValue: null,
          tagPattern: null,
        },
      })),
    },
    changeset: {
      findMany: jest.fn(async ({ where }: { where: Row }) => pick(where)),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = pick(where);
        for (const c of hit) Object.assign(c, data);
        return { count: hit.length };
      }),
    },
    promoteRun: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        const run = { id: `00000000-run${runs.length}`, ...data };
        runs.push(run);
        return run;
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const run = runs.find((r) => r.id === where.id)!;
        Object.assign(run, data);
        return run;
      }),
    },
    auditLogEntry: { createMany: jest.fn(async () => ({ count: 0 })) },
  };
  const emit = jest.fn(async () => ({}));
  const elSvc = { eventlog: { emit } } as unknown as EventlogService;
  const svc = new PromoteService(
    fakePrisma(tx),
    fakeTenant({ organizationId: ORG_A, userId: USER_A, role: 'operator' }),
    elSvc,
  );
  return { svc, tx, emit, changesets };
}

const merged = (id: string, prNumber: number, extra: Row = {}): Row => ({
  id,
  projectId: 'p-1',
  dailyRunId: 'run-1',
  status: 'dev_deployed',
  prNumber,
  droppedAt: null,
  lastPromoteRunId: null,
  ...extra,
});

describe('PromoteService (Build release)', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.GITHUB_APP_ID = '1';
    process.env.GITHUB_APP_PRIVATE_KEY = 'k';
    execaMock.mockClear();
  });
  afterAll(() => {
    process.env = env;
  });

  it('marks the released changesets promoted and emits one CHANGESET_PROMOTED each', async () => {
    const { svc, emit, changesets } = setup({
      kind: 'auto_deploy',
      changesets: [merged('cs-1', 1), merged('cs-2', 2), merged('cs-3', 3)],
    });

    const run = await svc.promote('web', ['cs-1', 'cs-2']);

    expect(run.status).toBe('completed');
    const [a, b, c] = changesets;
    expect(a).toMatchObject({ status: 'promoted', lastPromoteRunId: run.id });
    expect(b).toMatchObject({ status: 'promoted', lastPromoteRunId: run.id });
    // Not approved: stays in Ready to promote.
    expect(c).toMatchObject({ status: 'dev_deployed', lastPromoteRunId: null });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CHANGESET_PROMOTED',
        changesetId: 'cs-1',
        dailyRunId: 'run-1',
        actor: { kind: 'user', id: USER_A },
        payload: expect.objectContaining({
          changesetId: 'cs-1',
          promoteRunId: run.id,
          strategyKind: 'auto_deploy',
        }),
      }),
    );
  });

  it('leaves changesets in Ready to promote when a cherry-pick conflicts', async () => {
    const { svc, emit, changesets } = setup({
      kind: 'auto_deploy',
      changesets: [merged('cs-1', 1)],
    });
    execaMock.mockImplementation(async (...args: unknown[]) => {
      const argv = args[1] as string[];
      if (argv[0] === 'cherry-pick' && argv[1] !== '--abort') throw new Error('conflict');
      return { stdout: '' };
    });

    const run = await svc.promote('web', ['cs-1']);

    expect(run.status).toBe('conflict');
    expect(changesets[0]).toMatchObject({ status: 'dev_deployed', lastPromoteRunId: null });
    expect(emit).not.toHaveBeenCalled();
    execaMock.mockImplementation(async () => ({ stdout: 'abc1234def' }));
  });

  it('leaves changesets in Ready to promote when the production trigger fails', async () => {
    const { svc, emit, changesets } = setup({
      kind: 'manual_workflow',
      changesets: [merged('cs-1', 1)],
    });
    vcs.dispatchWorkflow.mockRejectedValueOnce(new Error('workflow not found'));

    const run = await svc.promote('web', ['cs-1']);

    expect(run.status).toBe('failed');
    expect(changesets[0]).toMatchObject({ status: 'dev_deployed', lastPromoteRunId: null });
    expect(emit).not.toHaveBeenCalled();
  });

  it('refuses changesets that already shipped or were rolled back', async () => {
    for (const extra of [
      { status: 'promoted' },
      { status: 'rolled_back' },
      { lastPromoteRunId: 'old-run' },
    ]) {
      const { svc, tx, changesets } = setup({
        kind: 'auto_deploy',
        changesets: [merged('cs-1', 1, extra)],
      });
      await expect(svc.promote('web', ['cs-1'])).rejects.toThrow(/already_promoted/);
      expect(tx.promoteRun.create).not.toHaveBeenCalled();
      expect(changesets[0]).toMatchObject(extra);
    }
  });

  it('single environment: Mark reviewed marks the changesets promoted too', async () => {
    const { svc, emit, changesets } = setup({
      kind: 'single_env',
      changesets: [merged('cs-1', 1)],
    });

    const run = await svc.promote('web', ['cs-1']);

    expect(run.status).toBe('completed');
    expect(changesets[0]).toMatchObject({ status: 'promoted', lastPromoteRunId: run.id });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CHANGESET_PROMOTED',
        payload: expect.objectContaining({ strategyKind: 'single_env', releaseRef: null }),
      }),
    );
  });

  it('single environment refuses rows that already shipped', async () => {
    const { svc, tx } = setup({
      kind: 'single_env',
      changesets: [merged('cs-1', 1, { status: 'rolled_back' })],
    });
    await expect(svc.promote('web', ['cs-1'])).rejects.toThrow(/already_promoted/);
    expect(tx.promoteRun.create).not.toHaveBeenCalled();
  });
});

describe('alreadyShipped', () => {
  it('is true for released or rolled-back rows only', () => {
    expect(alreadyShipped({ status: 'dev_deployed', lastPromoteRunId: null })).toBe(false);
    expect(alreadyShipped({ status: 'deferred', lastPromoteRunId: null })).toBe(false);
    expect(alreadyShipped({ status: 'dev_deployed', lastPromoteRunId: 'r' })).toBe(true);
    expect(alreadyShipped({ status: 'promoted', lastPromoteRunId: null })).toBe(true);
    expect(alreadyShipped({ status: 'rolled_back', lastPromoteRunId: null })).toBe(true);
  });
});
