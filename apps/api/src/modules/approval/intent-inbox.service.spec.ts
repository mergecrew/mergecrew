/**
 * Tasks queued from the UI: create (title / description / context paths /
 * budget profile), cancel before pickup, and the repo tree the context
 * picker browses. The tree always comes from the project's own connected
 * repo, through a provider bound to the caller's org.
 */
const listTree = jest.fn(async (_repo: unknown, _ref: string) => ({
  truncated: false,
  entries: [
    { path: 'README.md', type: 'file' as const },
    { path: 'docs', type: 'dir' as const },
    { path: 'docs/MISSION.md', type: 'file' as const },
    { path: 'docs/specs', type: 'dir' as const },
    { path: 'docs/specs/api.md', type: 'file' as const },
    { path: 'src', type: 'dir' as const },
    { path: 'src/index.ts', type: 'file' as const },
  ],
}));
const providerConfigs: Array<{ authorizeInstallation?: (id: string) => Promise<void> }> = [];
jest.mock('@mergecrew/adapters-vcs', () => {
  class GitHubProvider {
    constructor(cfg: { authorizeInstallation?: (id: string) => Promise<void> }) {
      providerConfigs.push(cfg);
    }
    listTree = async (repo: { installationId: string }, ref: string) => {
      const cfg = providerConfigs[providerConfigs.length - 1]!;
      if (cfg.authorizeInstallation) await cfg.authorizeInstallation(repo.installationId);
      return listTree(repo, ref);
    };
  }
  return {
    getGitHubAppCredentials: () => ({ appId: '1', privateKey: 'k' }),
    GitHubProvider,
    createBoundGitHubProvider: (cfg: any) => new GitHubProvider(cfg),
  };
});

import 'reflect-metadata';
import { ROLE_KEY } from '../../common/role.guard';
import { IntentInboxController } from './intent-inbox.controller';
import { IntentInboxService, markdownTree } from './intent-inbox.service';

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const INTENT = '00000000-0000-4000-8000-000000000001';

interface Fixture {
  connectedRepo?: Record<string, unknown> | null;
  budgetProfiles?: Record<string, unknown>;
  intents?: Array<{ id: string; status: string }>;
  bindings?: Array<{ organizationId: string; installationId: string }>;
}

function makeService(orgId: string, fx: Fixture = {}) {
  const created: any[] = [];
  const intents = fx.intents ?? [];
  const tx = (scope: string) => ({
    project: {
      findFirst: async ({ where }: any) =>
        where.organizationId === scope && where.slug === 'shop'
          ? { id: 'p1', organizationId: scope, connectedRepo: fx.connectedRepo ?? null }
          : null,
    },
    lifecycle: {
      findFirst: async () => ({ parsed: fx.budgetProfiles ? { budgetProfiles: fx.budgetProfiles } : {} }),
    },
    intentInboxItem: {
      create: async ({ data }: any) => (created.push(data), { id: 'new', ...data }),
      updateMany: async ({ where, data }: any) => {
        const row = intents.find((i) => i.id === where.id && i.status === where.status);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      findFirst: async ({ where }: any) => intents.find((i) => i.id === where.id) ?? null,
    },
    orgGithubInstallation: {
      findFirst: async ({ where }: any) =>
        (fx.bindings ?? []).some(
          (b) => b.organizationId === scope && b.organizationId === where.organizationId && b.installationId === where.installationId,
        )
          ? { id: 'b' }
          : null,
    },
  });
  const prisma = { withTenant: async (o: string, fn: (t: any) => Promise<unknown>) => fn(tx(o)) } as any;
  const tenant = { require: () => ({ organizationId: orgId, organizationSlug: 'acme', userId: 'u1', role: 'operator' }) } as any;
  return { svc: new IntentInboxService(prisma, tenant), created, intents };
}

const githubRepo = {
  id: 'cr1',
  vcsProvider: 'github',
  installationId: '77',
  repoId: '1',
  repoFullName: 'acme/shop',
  defaultBranch: 'main',
  basePrBranch: null,
  disabledAt: null,
};

beforeEach(() => {
  listTree.mockClear();
  providerConfigs.length = 0;
});

describe('IntentInboxService.create', () => {
  it('stores title + markdown description as the body and the picked paths as context', async () => {
    const { svc, created } = makeService(ORG_A);
    await svc.create('shop', {
      title: 'Add a CSV export',
      description: 'Follow the spec.\n\n- one table',
      contextPaths: ['docs/MISSION.md', './docs/specs/', 'docs/MISSION.md'],
    });
    expect(created[0]).toMatchObject({
      organizationId: ORG_A,
      projectId: 'p1',
      submittedByUserId: 'u1',
      body: 'Add a CSV export\n\nFollow the spec.\n\n- one table',
      contextPaths: ['docs/MISSION.md', 'docs/specs/'],
    });
  });

  it('tags the body with a budget profile the lifecycle defines, and refuses unknown ones', async () => {
    const { svc, created } = makeService(ORG_A, { budgetProfiles: { default: {}, research: {} } });
    await svc.create('shop', { title: 'Compare three charting libraries', budgetProfile: 'research' });
    expect(created[0].body).toBe('[research] Compare three charting libraries');
    await expect(svc.create('shop', { title: 'x', budgetProfile: 'huge' })).rejects.toThrow(/no budget profile named "huge"/);
  });

  it('refuses a budget profile when the lifecycle has none', async () => {
    const { svc } = makeService(ORG_A);
    await expect(svc.create('shop', { title: 'x', budgetProfile: 'research' })).rejects.toThrow(/no budget profile/);
  });

  it('keeps the legacy { body } form working', async () => {
    const { svc, created } = makeService(ORG_A);
    await svc.create('shop', { body: 'Fix the flaky login test' });
    expect(created[0]).toMatchObject({ body: 'Fix the flaky login test', contextPaths: [] });
  });

  it('refuses an empty task, paths outside the repo, and too many paths', async () => {
    const { svc, created } = makeService(ORG_A);
    await expect(svc.create('shop', { title: '  ' })).rejects.toThrow(/title/);
    await expect(svc.create('shop', { title: 'x', contextPaths: ['../etc/passwd'] })).rejects.toThrow(/not paths inside/);
    const many = Array.from({ length: 21 }, (_, i) => `docs/${i}.md`);
    await expect(svc.create('shop', { title: 'x', contextPaths: many })).rejects.toThrow(/at most 20/);
    expect(created).toHaveLength(0);
  });

  it("can't queue into another org's project", async () => {
    const { svc } = makeService(ORG_B);
    await expect(svc.create('other', { title: 'x' })).rejects.toThrow(/not found/);
  });
});

describe('IntentInboxService.cancel', () => {
  it('cancels a queued task', async () => {
    const { svc, intents } = makeService(ORG_A, { intents: [{ id: INTENT, status: 'queued' }] });
    await expect(svc.cancel('shop', INTENT)).resolves.toEqual({ id: INTENT, status: 'cancelled' });
    expect(intents[0]).toMatchObject({ status: 'cancelled', cancelReason: 'user' });
  });

  it('refuses once a run picked the task up (409)', async () => {
    const { svc, intents } = makeService(ORG_A, { intents: [{ id: INTENT, status: 'picked_up' }] });
    await expect(svc.cancel('shop', INTENT)).rejects.toMatchObject({ httpStatus: 409 });
    expect(intents[0]!.status).toBe('picked_up');
  });

  it('404s on an unknown task', async () => {
    const { svc } = makeService(ORG_A);
    await expect(svc.cancel('shop', INTENT)).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe('IntentInboxService.repoTree', () => {
  it("lists markdown files and their folders from the project's connected repo", async () => {
    const { svc } = makeService(ORG_A, {
      connectedRepo: { ...githubRepo, basePrBranch: 'develop' },
      bindings: [{ organizationId: ORG_A, installationId: '77' }],
    });
    const r = await svc.repoTree('shop');
    expect(listTree).toHaveBeenCalledWith(
      expect.objectContaining({ installationId: '77', repoFullName: 'acme/shop' }),
      'develop',
    );
    expect(r).toEqual({
      repoFullName: 'acme/shop',
      ref: 'develop',
      truncated: false,
      entries: [
        { path: 'docs', type: 'dir' },
        { path: 'docs/MISSION.md', type: 'file' },
        { path: 'docs/specs', type: 'dir' },
        { path: 'docs/specs/api.md', type: 'file' },
        { path: 'README.md', type: 'file' },
      ],
    });
    // Cached for a minute: the picker can reopen without another GitHub call.
    await svc.repoTree('shop');
    expect(listTree).toHaveBeenCalledTimes(1);
  });

  it('refuses when the installation is not bound to the caller org', async () => {
    const { svc } = makeService(ORG_A, {
      connectedRepo: githubRepo,
      bindings: [{ organizationId: ORG_B, installationId: '77' }],
    });
    await expect(svc.repoTree('shop')).rejects.toThrow();
    expect(listTree).not.toHaveBeenCalled();
    expect(providerConfigs[0]?.authorizeInstallation).toBeDefined();
  });

  it('refuses without a connected (enabled) repo', async () => {
    await expect(makeService(ORG_A).svc.repoTree('shop')).rejects.toThrow(/Connect a GitHub repository/);
    await expect(
      makeService(ORG_A, { connectedRepo: { ...githubRepo, disabledAt: new Date() } }).svc.repoTree('shop'),
    ).rejects.toThrow(/Connect a GitHub repository/);
  });
});

describe('markdownTree', () => {
  it('drops folders with no markdown under them', () => {
    expect(
      markdownTree([
        { path: 'src', type: 'dir' },
        { path: 'src/a.ts', type: 'file' },
        { path: 'notes.MD', type: 'file' },
      ]),
    ).toEqual([{ path: 'notes.MD', type: 'file' }]);
  });
});

describe('IntentInboxController roles', () => {
  const role = (method: keyof IntentInboxController) =>
    Reflect.getMetadata(ROLE_KEY, IntentInboxController.prototype[method]);

  it('needs operator to queue, cancel or browse the repo; reads are open to members', () => {
    expect(role('create')).toBe('operator');
    expect(role('cancel')).toBe('operator');
    expect(role('repoTree')).toBe('operator');
    expect(role('list')).toBeUndefined();
    expect(role('options')).toBeUndefined();
  });
});
