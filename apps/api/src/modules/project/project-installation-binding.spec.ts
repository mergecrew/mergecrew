/**
 * connect-repo / installation-repos / github-actions deploy targets must
 * refuse GitHub App installations that aren't bound to the calling org;
 * connect-repo must only store a repo GitHub says the installation can
 * access (with GitHub's identity, not the client's); a github-issues
 * tracker may only target the connected repo.
 */
const listInstallationRepos = jest.fn(async (_installationId: string) => [
  { repoId: '1', repoFullName: 'Acme/Shop', defaultBranch: 'trunk', private: true },
  { repoId: '2', repoFullName: 'acme/blog', defaultBranch: 'main', private: false },
]);
const providerConfigs: Array<{ authorizeInstallation?: (id: string) => Promise<void> }> = [];
const tokenScopes: Array<{ installationId: string; scope: unknown }> = [];
jest.mock('@mergecrew/adapters-vcs', () => {
  class GitHubProvider {
    constructor(cfg: { authorizeInstallation?: (id: string) => Promise<void> }) {
      providerConfigs.push(cfg);
    }
    // Same contract as the real provider: the binding hook runs before
    // any installation token is minted.
    listInstallationRepos = async (installationId: string) => {
      const cfg = providerConfigs[providerConfigs.length - 1]!;
      if (cfg.authorizeInstallation) await cfg.authorizeInstallation(installationId);
      return listInstallationRepos(installationId);
    };
    getInstallationToken = async (installationId: string, scope: unknown) => {
      const cfg = providerConfigs[providerConfigs.length - 1]!;
      if (cfg.authorizeInstallation) await cfg.authorizeInstallation(installationId);
      tokenScopes.push({ installationId, scope });
      return 'ghs_app';
    };
  }
  return {
    getGitHubAppCredentials: () => ({ appId: '1', privateKey: 'k' }),
    GitHubProvider,
    createBoundGitHubProvider: (cfg: any) => new GitHubProvider(cfg),
  };
});
// ESM-only Octokit underneath; not exercised here.
const issuesProviders: Array<{ installationToken: string; repoFullName: string }> = [];
jest.mock('@mergecrew/adapters-tracker', () => ({
  GitHubIssuesProvider: class {
    constructor(cfg: { installationToken: string; repoFullName: string }) {
      issuesProviders.push(cfg);
    }
    listIssues = async () => [{ id: '7', title: 'First', status: 'open', url: 'u' }];
  },
}));

import { ForbiddenError, ValidationError } from '@mergecrew/domain';
import { ProjectService, isDevMode } from './project.service';

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';

type Write = { table: string; data: any };

function makeService(
  orgId: string,
  bindings: Array<{ organizationId: string; installationId: string }>,
  opts: {
    connectedRepo?: {
      repoFullName: string;
      installationId?: string;
      repoId?: string | null;
    } | null;
    trackerTarget?: { adapterId: string; config: Record<string, unknown> } | null;
  } = {},
) {
  const writes: Write[] = [];
  const tx = (scope: string) => ({
    orgGithubInstallation: {
      findFirst: async ({ where }: any) =>
        bindings.some(
          (b) => b.organizationId === scope && b.organizationId === where.organizationId && b.installationId === where.installationId,
        )
          ? { id: 'b' }
          : null,
    },
    connectedRepo: {
      upsert: async (args: any) => (writes.push({ table: 'connectedRepo', data: args.create }), { id: 'cr' }),
      findUnique: async () => opts.connectedRepo ?? null,
      findFirst: async () => opts.connectedRepo ?? null,
    },
    trackerTarget: {
      findUnique: async () => opts.trackerTarget ?? null,
      upsert: async (args: any) => (writes.push({ table: 'trackerTarget', data: args.create }), { id: 'tt' }),
    },
    deployTarget: { upsert: async (args: any) => (writes.push({ table: 'deployTarget', data: args.create }), { id: 'dt' }) },
    projectSecret: {
      deleteMany: async (args: any) => (
        writes.push({ table: 'projectSecret.deleteMany', data: args.where }),
        { count: 1 }
      ),
    },
  });
  const prisma = { withTenant: async (o: string, fn: (t: any) => Promise<unknown>) => fn(tx(o)) } as any;
  const tenant = { require: () => ({ organizationId: orgId, organizationSlug: 'x', userId: 'u', role: 'operator' }) } as any;
  const telemetry = { emit: async () => {} } as any;
  const svc = new ProjectService(prisma, tenant, {} as any, telemetry, {} as any);
  (svc as any).detail = async () => ({ id: 'p1', organizationId: orgId });
  return { svc, writes, tables: () => writes.map((w) => w.table) };
}

const repoInput = (installationId: string, over: Partial<{ repoId: string; repoFullName: string; defaultBranch: string }> = {}) => ({
  installationId,
  repoId: '1',
  repoFullName: 'acme/shop',
  defaultBranch: 'main',
  ...over,
});

describe('installation binding checks in ProjectService', () => {
  const saved = { ...process.env };
  const bindings = [{ organizationId: ORG_A, installationId: '111' }];

  beforeEach(() => {
    listInstallationRepos.mockClear();
    providerConfigs.length = 0;
    process.env.NODE_ENV = 'production';
    process.env.MERGECREW_DEV_AUTO_LOGIN = 'false';
  });
  afterAll(() => {
    process.env = saved;
  });

  it('lists repos for an installation bound to the caller org', async () => {
    const { svc } = makeService(ORG_A, bindings);
    await expect(svc.listInstallationRepos('111')).resolves.toHaveLength(2);
  });

  it("returns 403 for another org's installation without calling GitHub", async () => {
    const { svc } = makeService(ORG_B, bindings);
    await expect(svc.listInstallationRepos('111')).rejects.toBeInstanceOf(ForbiddenError);
    await expect(svc.listInstallationRepos('999')).rejects.toBeInstanceOf(ForbiddenError);
    expect(listInstallationRepos).not.toHaveBeenCalled();
  });

  it("connects a repo through a bound installation using GitHub's repo identity", async () => {
    const { svc, writes } = makeService(ORG_A, bindings);
    // Client sends stale casing + a wrong default branch; GitHub wins.
    await svc.connectRepo('p', repoInput('111', { repoFullName: 'acme/shop', defaultBranch: 'main' }));
    const cr = writes.find((w) => w.table === 'connectedRepo')!.data;
    expect(cr).toMatchObject({ installationId: '111', repoId: '1', repoFullName: 'Acme/Shop', defaultBranch: 'trunk' });
    // Tracker auto-wired with the verified name.
    const tt = writes.find((w) => w.table === 'trackerTarget')!.data;
    expect(tt).toMatchObject({ adapterId: 'github-issues', config: { repoFullName: 'Acme/Shop' } });
    expect(listInstallationRepos).toHaveBeenCalledWith('111');
  });

  it('matches by repo id first, so a client-sent name cannot override it', async () => {
    const { svc, writes } = makeService(ORG_A, bindings);
    await svc.connectRepo('p', repoInput('111', { repoId: '2', repoFullName: 'victim/private' }));
    expect(writes.find((w) => w.table === 'connectedRepo')!.data).toMatchObject({
      repoId: '2',
      repoFullName: 'acme/blog',
    });
  });

  it('refuses a repo that is not in the installation', async () => {
    const { svc, writes } = makeService(ORG_A, bindings);
    await expect(
      svc.connectRepo('p', repoInput('111', { repoId: '1478986803', repoFullName: 'thiagotigaz/claudedvan' })),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      svc.connectRepo('p', repoInput('111', { repoId: '', repoFullName: 'other/repo' })),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(writes).toEqual([]);
  });

  it("refuses to connect through another org's installation or an unbound one", async () => {
    const { svc, writes } = makeService(ORG_B, bindings);
    await expect(svc.connectRepo('p', repoInput('111'))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(svc.connectRepo('p', repoInput('187802178'))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(svc.connectRepo('p', repoInput('12 OR 1=1'))).rejects.toBeInstanceOf(ValidationError);
    expect(writes).toEqual([]);
    expect(listInstallationRepos).not.toHaveBeenCalled();
  });

  it("refuses the 'manual' placeholder outside dev mode, allows it in dev", async () => {
    const prod = makeService(ORG_A, bindings);
    await expect(prod.svc.connectRepo('p', repoInput('manual'))).rejects.toBeInstanceOf(ForbiddenError);
    expect(prod.writes).toEqual([]);

    // Auto-login alone is not dev mode in production.
    process.env.MERGECREW_DEV_AUTO_LOGIN = 'true';
    const prodAutoLogin = makeService(ORG_A, bindings);
    await expect(prodAutoLogin.svc.connectRepo('p', repoInput('manual'))).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    process.env.NODE_ENV = 'development';
    const dev = makeService(ORG_A, bindings);
    await dev.svc.connectRepo('p', repoInput('manual'));
    expect(dev.tables()).toContain('connectedRepo');
  });

  it("refuses the 'manual' placeholder in demo mode, even in dev mode", async () => {
    // The trial stack: dev auto-login and demo mode both on.
    process.env.NODE_ENV = 'development';
    process.env.MERGECREW_DEV_AUTO_LOGIN = 'true';
    process.env.MERGECREW_DEMO_MODE = '1';
    try {
      const demo = makeService(ORG_A, bindings);
      const err = await demo.svc.connectRepo('p', repoInput('manual')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).message).toMatch(/demo mode is on/);
      expect((err as ForbiddenError).details).toEqual({ reason: 'MANUAL_REPO_REFUSED' });
      expect(demo.writes).toEqual([]);

      // A real installation still connects in demo mode.
      const real = makeService(ORG_A, bindings);
      await real.svc.connectRepo('p', repoInput('111'));
      expect(real.tables()).toContain('connectedRepo');

      // Demo mode off: the dev shortcut works again.
      process.env.MERGECREW_DEMO_MODE = '0';
      const dev = makeService(ORG_A, bindings);
      await dev.svc.connectRepo('p', repoInput('manual'));
      expect(dev.tables()).toContain('connectedRepo');
    } finally {
      delete process.env.MERGECREW_DEMO_MODE;
    }
  });

  it('refuses github-actions deploy targets with an unbound installation', async () => {
    const { svc, writes } = makeService(ORG_B, bindings);
    await expect(
      svc.upsertDeployTarget('p', { kind: 'dev', adapterId: 'github-actions', config: { installationId: '111' } }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(writes).toEqual([]);
    const ok = makeService(ORG_A, bindings);
    await ok.svc.upsertDeployTarget('p', { kind: 'dev', adapterId: 'github-actions', config: { installationId: '111' } });
    expect(ok.tables()).toContain('deployTarget');
  });
});

describe('github-issues tracker is limited to the connected repo', () => {
  it('refuses a repo other than the connected one', async () => {
    const { svc, writes } = makeService(ORG_B, [], { connectedRepo: { repoFullName: 'evil/own-repo' } });
    await expect(
      svc.upsertTracker('p', { adapterId: 'github-issues', config: { repoFullName: 'thiagotigaz/claudedvan' } }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(writes).toEqual([]);
  });

  it('refuses github-issues when no repo is connected', async () => {
    const { svc, writes } = makeService(ORG_A, [], { connectedRepo: null });
    await expect(
      svc.upsertTracker('p', { adapterId: 'github-issues', config: { repoFullName: 'acme/shop' } }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(writes).toEqual([]);
  });

  it('accepts the connected repo case-insensitively and stores its canonical name', async () => {
    const { svc, writes } = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'Acme/Shop' } });
    await svc.upsertTracker('p', { adapterId: 'github-issues', config: { repoFullName: 'acme/shop' } });
    expect(writes).toEqual([
      { table: 'trackerTarget', data: expect.objectContaining({ config: { repoFullName: 'Acme/Shop' } }) },
    ]);
  });

  it('stores a valid trusted-intake approval label and rejects a malformed one', async () => {
    const ok = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'acme/shop' } });
    await ok.svc.upsertTracker('p', {
      adapterId: 'github-issues',
      config: { repoFullName: 'acme/shop', approvalLabel: '  ai:approved ' },
    });
    expect(ok.writes[0]!.data.config).toEqual({ repoFullName: 'acme/shop', approvalLabel: 'ai:approved' });

    const blank = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'acme/shop' } });
    await blank.svc.upsertTracker('p', { adapterId: 'github-issues', config: { repoFullName: 'acme/shop', approvalLabel: '' } });
    expect(blank.writes[0]!.data.config).toEqual({ repoFullName: 'acme/shop' });

    const bad = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'acme/shop' } });
    await expect(
      bad.svc.upsertTracker('p', { adapterId: 'github-issues', config: { repoFullName: 'acme/shop', approvalLabel: 'a,b' } }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(bad.writes).toEqual([]);
  });

  it('stores the issue-backlog settings and rejects bad ones', async () => {
    const ok = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'acme/shop' } });
    await ok.svc.upsertTracker('p', {
      adapterId: 'github-issues',
      config: {
        repoFullName: 'acme/shop',
        proposedLabel: ' ai:idea ',
        inProgressLabel: ' ai:working ',
        needsOwnerLabel: ' ai:ask-me ',
        autoQueueMaintainerIssues: true,
        queueBacklogIssues: true,
        maxIssuesPerRun: 3,
        priorityOrder: [' Mobile web ', '', 'mobile web', 'bug'],
      },
    });
    expect(ok.writes[0]!.data.config).toEqual({
      repoFullName: 'acme/shop',
      proposedLabel: 'ai:idea',
      inProgressLabel: 'ai:working',
      needsOwnerLabel: 'ai:ask-me',
      autoQueueMaintainerIssues: true,
      queueBacklogIssues: true,
      maxIssuesPerRun: 3,
      priorityOrder: ['Mobile web', 'bug'],
    });

    // Defaults aren't stored.
    const defaults = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'acme/shop' } });
    await defaults.svc.upsertTracker('p', {
      adapterId: 'github-issues',
      config: {
        repoFullName: 'acme/shop',
        proposedLabel: '',
        inProgressLabel: ' ',
        needsOwnerLabel: '',
        autoQueueMaintainerIssues: false,
        queueBacklogIssues: false,
        priorityOrder: [' '],
      },
    });
    expect(defaults.writes[0]!.data.config).toEqual({ repoFullName: 'acme/shop' });

    for (const config of [
      { proposedLabel: 'a,b' },
      { proposedLabel: 'mergecrew:ready' },
      { approvalLabel: 'go', proposedLabel: 'GO' },
      { inProgressLabel: 'a,b' },
      { inProgressLabel: 'mergecrew:ready' },
      { inProgressLabel: 'Mergecrew:Proposed' },
      { approvalLabel: 'go', inProgressLabel: 'go' },
      { proposedLabel: 'idea', inProgressLabel: 'IDEA' },
      { needsOwnerLabel: 'a,b' },
      { needsOwnerLabel: 'mergecrew:ready' },
      { needsOwnerLabel: 'Mergecrew:In-Progress' },
      { proposedLabel: 'idea', needsOwnerLabel: 'idea' },
      { autoQueueMaintainerIssues: 'yes' },
      { queueBacklogIssues: 'true' },
      { queueBacklogIssues: 1 },
      { maxIssuesPerRun: -1 },
      { maxIssuesPerRun: 1.5 },
      { maxIssuesPerRun: 1000 },
      { priorityOrder: [7] },
      { priorityOrder: { a: 1 } },
      { priorityOrder: ['x'.repeat(101)] },
      { priorityOrder: Array.from({ length: 51 }, (_, i) => `m${i}`) },
    ]) {
      const bad = makeService(ORG_A, [], { connectedRepo: { repoFullName: 'acme/shop' } });
      await expect(
        bad.svc.upsertTracker('p', { adapterId: 'github-issues', config: { repoFullName: 'acme/shop', ...config } }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(bad.writes).toEqual([]);
    }
  });

  it("refuses Linear: runs don't support it yet", async () => {
    const { svc, writes } = makeService(ORG_A, [], { connectedRepo: null });
    const save = svc.upsertTracker('p', {
      adapterId: 'linear',
      config: { teamId: 't' },
      token: 'lin_x',
    });
    await expect(save).rejects.toBeInstanceOf(ValidationError);
    await expect(svc.upsertTracker('p', { adapterId: 'linear', config: {} })).rejects.toMatchObject(
      { message: expect.stringContaining("Linear isn't supported") },
    );
    expect(writes).toEqual([]);
  });

  it("switching a saved Linear tracker to GitHub Issues drops Linear's token", async () => {
    const { svc, tables } = makeService(ORG_A, [], {
      connectedRepo: { repoFullName: 'acme/shop' },
      trackerTarget: { adapterId: 'linear', config: { teamId: 't' } },
    });
    await svc.upsertTracker('p', {
      adapterId: 'github-issues',
      config: { repoFullName: 'acme/shop' },
    });
    expect(tables()).toEqual(['trackerTarget', 'projectSecret.deleteMany']);

    const same = makeService(ORG_A, [], {
      connectedRepo: { repoFullName: 'acme/shop' },
      trackerTarget: { adapterId: 'github-issues', config: { repoFullName: 'acme/shop' } },
    });
    await same.svc.upsertTracker('p', {
      adapterId: 'github-issues',
      config: { repoFullName: 'acme/shop' },
    });
    expect(same.tables()).toEqual(['trackerTarget']);
  });
});

describe('tracker test connection', () => {
  const bound = [{ organizationId: ORG_A, installationId: '111' }];
  const connected = { repoFullName: 'Acme/Shop', installationId: '111', repoId: '1' };

  beforeEach(() => {
    tokenScopes.length = 0;
    issuesProviders.length = 0;
  });

  it('says a saved Linear tracker is not supported', async () => {
    const { svc } = makeService(ORG_A, bound, {
      trackerTarget: { adapterId: 'linear', config: { teamId: 't' } },
    });
    (svc as any).getSecretPlaintext = async () => 'lin_x';
    await expect(svc.testTracker('p')).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("Linear isn't supported as an issue tracker yet"),
    });
  });

  it('uses the GitHub App for GitHub Issues without a stored token', async () => {
    const { svc } = makeService(ORG_A, bound, {
      connectedRepo: connected,
      trackerTarget: { adapterId: 'github-issues', config: { repoFullName: 'Acme/Shop' } },
    });
    (svc as any).getSecretPlaintext = async () => null;
    await expect(svc.testTracker('p')).resolves.toMatchObject({ ok: true, sample: [{ id: '7' }] });
    expect(tokenScopes).toEqual([
      {
        installationId: '111',
        scope: {
          repoId: '1',
          repoFullName: 'Acme/Shop',
          permissions: { issues: 'read', metadata: 'read' },
        },
      },
    ]);
    expect(issuesProviders[0]).toMatchObject({
      installationToken: 'ghs_app',
      repoFullName: 'Acme/Shop',
    });
  });

  it('prefers a stored token, and mints none for another repository', async () => {
    const stored = makeService(ORG_A, bound, {
      connectedRepo: connected,
      trackerTarget: { adapterId: 'github-issues', config: { repoFullName: 'Acme/Shop' } },
    });
    (stored.svc as any).getSecretPlaintext = async () => 'ghp_user';
    await expect(stored.svc.testTracker('p')).resolves.toMatchObject({ ok: true });
    expect(issuesProviders[0]).toMatchObject({ installationToken: 'ghp_user' });

    const other = makeService(ORG_A, bound, {
      connectedRepo: connected,
      trackerTarget: { adapterId: 'github-issues', config: { repoFullName: 'victim/private' } },
    });
    (other.svc as any).getSecretPlaintext = async () => null;
    await expect(other.svc.testTracker('p')).resolves.toMatchObject({ ok: false });
    expect(tokenScopes).toEqual([]);
  });

  it("refuses to mint through an installation that isn't bound to the org", async () => {
    const { svc } = makeService(ORG_B, bound, {
      connectedRepo: connected,
      trackerTarget: { adapterId: 'github-issues', config: { repoFullName: 'Acme/Shop' } },
    });
    (svc as any).getSecretPlaintext = async () => null;
    await expect(svc.testTracker('p')).resolves.toMatchObject({ ok: false });
    expect(tokenScopes).toEqual([]);
  });
});

describe('deploy adapters that use operator credentials', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it.each(['fly', 'railway'])(
    'refuses %s for every org: runs never deploy through it',
    async (adapterId) => {
      process.env.MERGECREW_TRUSTED_ORG_IDS = ORG_A;
      const trusted = makeService(ORG_A, []);
      await expect(
        trusted.svc.upsertDeployTarget('p', { kind: 'dev', adapterId, config: { appName: 'x' } }),
      ).rejects.toMatchObject({ message: expect.stringContaining("isn't supported by runs") });
      await expect(
        trusted.svc.upsertDeployTarget('p', { kind: 'dev', adapterId, config: {} }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(trusted.writes).toEqual([]);
    },
  );

  it.each(['aws-direct', 'vercel', 'netlify', 'render'])(
    'refuses %s for an untrusted org and allows it for a trusted one',
    async (adapterId) => {
      process.env.MERGECREW_TRUSTED_ORG_IDS = ORG_A;
      delete process.env.MERGECREW_OWNER_ORG_ID;
      const untrusted = makeService(ORG_B, []);
      await expect(
        untrusted.svc.upsertDeployTarget('p', { kind: 'dev', adapterId, config: { cluster: 'x', service: 'mergecrew-prod-api' } }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(untrusted.writes).toEqual([]);

      const trusted = makeService(ORG_A, []);
      await trusted.svc.upsertDeployTarget('p', { kind: 'dev', adapterId, config: {} });
      expect(trusted.tables()).toEqual(['deployTarget']);
    },
  );

  it('tells the web picker whether the org may save them', () => {
    process.env.MERGECREW_TRUSTED_ORG_IDS = ORG_A;
    delete process.env.MERGECREW_OWNER_ORG_ID;
    expect(makeService(ORG_A, []).svc.operatorDeployAdaptersAllowed()).toBe(true);
    expect(makeService(ORG_B, []).svc.operatorDeployAdaptersAllowed()).toBe(false);
  });

  it('still allows external-ci for any org', async () => {
    delete process.env.MERGECREW_TRUSTED_ORG_IDS;
    const { svc, tables } = makeService(ORG_B, []);
    await svc.upsertDeployTarget('p', { kind: 'dev', adapterId: 'external-ci', config: { url: 'https://x' } });
    expect(tables()).toEqual(['deployTarget']);
  });
});

describe('sentry error target', () => {
  function withSentry(status: number, body: unknown) {
    const { svc } = makeService(ORG_A, []);
    const writes: any[] = [];
    const calls: Array<{ url: string; auth?: string }> = [];
    (svc as any).prisma = {
      withTenant: async (_o: string, fn: (t: any) => Promise<unknown>) =>
        fn({ errorTarget: { upsert: async (a: any) => (writes.push(a.create.config), { id: 'et' }) } }),
    };
    (svc as any).setSecret = async () => {};
    (svc as any).getSecretPlaintext = async () => null;
    svc.fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, auth: init?.headers?.authorization });
      return { ok: status === 200, status, json: async () => body } as any;
    }) as any;
    return { svc, writes, calls };
  }

  it("stores Sentry's project id only after the tenant token proves access, ignoring a client-sent id", async () => {
    const { svc, writes, calls } = withSentry(200, { id: '4501', slug: 'web' });
    await svc.upsertErrorTarget('p', {
      adapterId: 'sentry',
      config: { org: 'acme', project: 'web', sentryProjectId: '1' },
      token: 'sntrys_abc',
    });
    expect(calls).toEqual([{ url: 'https://sentry.io/api/0/projects/acme/web/', auth: 'Bearer sntrys_abc' }]);
    expect(writes).toEqual([{ org: 'acme', project: 'web', sentryProjectId: '4501' }]);
  });

  it('refuses a project the token cannot read', async () => {
    const { svc, writes } = withSentry(403, {});
    await expect(
      svc.upsertErrorTarget('p', { adapterId: 'sentry', config: { org: 'victim', project: 'web' }, token: 't' }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(writes).toEqual([]);
  });

  it('without any token, saves the slugs but no routable project id', async () => {
    const { svc, writes, calls } = withSentry(200, { id: '1' });
    await svc.upsertErrorTarget('p', { adapterId: 'sentry', config: { org: 'acme', project: 'web', sentryProjectId: '9' } });
    expect(calls).toEqual([]);
    expect(writes).toEqual([{ org: 'acme', project: 'web' }]);
  });
});

describe('isDevMode', () => {
  it('follows MERGECREW_DEV_AUTO_LOGIN, else NODE_ENV', () => {
    expect(isDevMode({ NODE_ENV: 'production' })).toBe(false);
    expect(isDevMode({ NODE_ENV: 'development' })).toBe(true);
    expect(isDevMode({})).toBe(true);
    expect(isDevMode({ NODE_ENV: 'development', MERGECREW_DEV_AUTO_LOGIN: 'false' })).toBe(false);
  });

  it('stays off in production unless the explicit override is set', () => {
    expect(isDevMode({ NODE_ENV: 'production', MERGECREW_DEV_AUTO_LOGIN: 'true' })).toBe(false);
    expect(
      isDevMode({
        NODE_ENV: 'production',
        MERGECREW_DEV_AUTO_LOGIN: 'true',
        MERGECREW_INSECURE_DEV_AUTO_LOGIN_IN_PRODUCTION: 'true',
      }),
    ).toBe(true);
    // The secrets escape hatch does not cover dev auto-login.
    expect(
      isDevMode({
        NODE_ENV: 'production',
        MERGECREW_DEV_AUTO_LOGIN: 'true',
        MERGECREW_ALLOW_INSECURE_DEFAULTS: 'true',
      }),
    ).toBe(false);
  });
});
