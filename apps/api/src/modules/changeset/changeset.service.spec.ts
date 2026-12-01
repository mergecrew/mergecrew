jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn(),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({ GitHubProvider: jest.fn(), getGitHubAppCredentials: jest.fn() }));

import { ChangesetService } from './changeset.service';
import type { EventlogService } from '../../common/eventlog.service';
import type { QueueService } from '../../common/queue.service';
import { ORG_A, fakePrisma, fakeTenant, matches } from '../../../test/helpers';

// The changeset list + detail pages link to the GitHub PR (and any revert
// PR), so both endpoints must keep returning the PR fields. Guards against
// a future `select` narrowing them away.
const PR_FIELDS = {
  branch: 'mergecrew/cba0d8b4',
  prNumber: 2,
  prUrl: 'https://github.com/thiagotigaz/claudedvan/pull/2',
  revertPrNumber: 3,
  revertPrUrl: 'https://github.com/thiagotigaz/claudedvan/pull/3',
  dropRevertPrUrl: 'https://github.com/thiagotigaz/claudedvan/pull/4',
};

function setup() {
  const row = {
    id: 'cs-a',
    organizationId: ORG_A,
    projectId: 'p-a',
    status: 'pr_open',
    project: { slug: 'web', organizationId: ORG_A, deletedAt: null },
    ...PR_FIELDS,
  };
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
    timelineEvent: { findFirst: jest.fn(async () => null) },
  };
  const svc = new ChangesetService(
    fakePrisma(tx),
    fakeTenant({ organizationId: ORG_A, role: 'viewer' }),
    {} as unknown as QueueService,
    {} as unknown as EventlogService,
  );
  return { svc, tx };
}

describe('ChangesetService PR fields', () => {
  it('detail response carries the PR, branch and revert PR links', async () => {
    const { svc, tx } = setup();
    const cs = await svc.get('cs-a', 'web');
    expect(cs).toMatchObject(PR_FIELDS);
    expect(tx.changeset.findFirst.mock.calls[0]![0].select).toBeUndefined();
  });

  it('list rows carry the PR number, URL and branch', async () => {
    const { svc, tx } = setup();
    const items = await svc.list('web', {});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject(PR_FIELDS);
    expect(tx.changeset.findMany.mock.calls[0]![0].select).toBeUndefined();
  });
});
