jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn((r: { defaultBranch: string }) => r.defaultBranch),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({
  GitHubProvider: jest.fn(),
  getGitHubAppCredentials: jest.fn(() => ({ appId: '1', privateKey: 'k' })),
}));
const gh = {
  getPullRequestFiles: jest.fn(async () => []),
  revertPullRequest: jest.fn(async () => ({ revertPrNumber: 9 })),
};
jest.mock('../../common/github-providers', () => ({ githubProviderForOrg: jest.fn(() => gh) }));

import { ForbiddenError, GateRequiredError, ValidationError } from '@mergecrew/domain';
import { ChangesetService } from './changeset.service';
import type { EventlogService } from '../../common/eventlog.service';
import type { TenantContext } from '../../common/tenant-context.service';
import { ORG_A, fakePrisma, fakeTenant, matches } from '../../../test/helpers';

// Digest decisions record what a person decided. Only Build release
// marks a changeset promoted, and only the real rollback path marks it
// rolled_back, so the statuses match what shipped.

function setup(status: string, role: TenantContext['role'] = 'admin') {
  const row: Record<string, any> = {
    id: 'cs-1',
    organizationId: ORG_A,
    projectId: 'p-1',
    dailyRunId: 'run-1',
    status,
    prNumber: 4,
    revertPrNumber: null,
    project: { slug: 'web', organizationId: ORG_A, deletedAt: null },
  };
  const tx = {
    changeset: {
      findFirst: jest.fn(async ({ where }: any) => (matches(row, where) ? row : null)),
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
    },
    project: {
      findFirst: jest.fn(async () => ({ id: 'p-1', organizationId: ORG_A })),
    },
    connectedRepo: {
      findUnique: jest.fn(async () => ({
        installationId: 'inst-1',
        repoId: null,
        repoFullName: 'acme/web',
        defaultBranch: 'main',
      })),
    },
    decision: { create: jest.fn(async ({ data }: any) => ({ id: 'dec-1', ...data })) },
    auditLogEntry: { create: jest.fn(async () => ({})) },
  };
  const emit = jest.fn(async () => ({}));
  const svc = new ChangesetService(fakePrisma(tx), fakeTenant({ organizationId: ORG_A, role }), {
    eventlog: { emit },
  } as unknown as EventlogService);
  return { svc, tx, row, emit };
}

describe('ChangesetService.decide', () => {
  beforeEach(() => gh.revertPullRequest.mockClear());

  it('promote records an approval without changing status', async () => {
    const { svc, tx, row, emit } = setup('dev_deployed', 'operator');
    await svc.decide('cs-1', 'promote', 'ship it', 'web');
    expect(row.status).toBe('dev_deployed');
    expect(tx.changeset.update).not.toHaveBeenCalled();
    expect(tx.decision.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: 'promote', comment: 'ship it' }),
      }),
    );
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'AGENT_DECISION' }));
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'CHANGESET_PROMOTED' }));
  });

  it('promote still needs operator', async () => {
    const { svc, tx } = setup('dev_deployed', 'viewer');
    await expect(svc.decide('cs-1', 'promote', undefined, 'web')).rejects.toBeInstanceOf(
      GateRequiredError,
    );
    expect(tx.decision.create).not.toHaveBeenCalled();
  });

  it('defer records the decision without changing status', async () => {
    const { svc, tx, row } = setup('dev_deployed', 'operator');
    await svc.decide('cs-1', 'defer', undefined, 'web');
    expect(row.status).toBe('dev_deployed');
    expect(tx.changeset.update).not.toHaveBeenCalled();
    expect(tx.decision.create).toHaveBeenCalled();
  });

  it('rollback on a promoted changeset opens the revert PR and marks it rolled_back', async () => {
    const { svc, tx, row, emit } = setup('promoted');
    await svc.decide('cs-1', 'rollback', undefined, 'web');
    expect(gh.revertPullRequest).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      status: 'rolled_back',
      revertPrNumber: 9,
      revertPrUrl: 'https://github.com/acme/web/pull/9',
    });
    expect(tx.decision.create).toHaveBeenCalled();
    // One rollback event, from the rollback path itself.
    const types = (emit.mock.calls as unknown as Array<[{ type: string }]>).map((c) => c[0].type);
    expect(types).toEqual(['CHANGESET_ROLLED_BACK']);
  });

  it('rollback refuses a changeset that never shipped and records nothing', async () => {
    const { svc, tx, row } = setup('dev_deployed');
    await expect(svc.decide('cs-1', 'rollback', undefined, 'web')).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(row.status).toBe('dev_deployed');
    expect(gh.revertPullRequest).not.toHaveBeenCalled();
    expect(tx.decision.create).not.toHaveBeenCalled();
  });

  it('rollback needs admin, as POST .../rollback does', async () => {
    const { svc, tx } = setup('promoted', 'operator');
    await expect(svc.decide('cs-1', 'rollback', undefined, 'web')).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(gh.revertPullRequest).not.toHaveBeenCalled();
    expect(tx.decision.create).not.toHaveBeenCalled();
  });

  it('group promote records approvals only', async () => {
    const { svc, tx, row } = setup('dev_deployed', 'operator');
    const r = await svc.groupPromote('web', '2026-01-01', ['cs-1']);
    expect(r.decisions).toHaveLength(1);
    expect(row.status).toBe('dev_deployed');
    expect(tx.changeset.update).not.toHaveBeenCalled();
  });
});
