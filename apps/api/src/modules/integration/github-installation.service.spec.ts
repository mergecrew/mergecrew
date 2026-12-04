import { ConflictException } from '@nestjs/common';
import { ForbiddenError } from '@mergecrew/domain';
import { GitHubInstallationService } from './github-installation.service';
import { signInstallGrant, type InstallGrantClaims } from './github-install-tokens';

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const USER = '00000000-0000-0000-0000-0000000000c1';
const VERIFIED = new Date('2026-11-30T00:00:00Z');

type Binding = {
  organizationId: string;
  installationId: string;
  accountLogin: string | null;
  suspendedAt: Date | null;
  createdByUserId?: string | null;
  verifiedAt?: Date | null;
  adminVerifiedAt?: Date | null;
  accountType?: string | null;
};
type Repo = { id: string; organizationId: string; projectId: string; installationId: string; repoId: string; repoFullName: string; disabledAt?: Date | null; disabledReason?: string | null };
type Tracker = { projectId: string; organizationId: string; adapterId: string; disabledAt?: Date | null; disabledReason?: string | null };
type Deploy = { id: string; organizationId: string; adapterId: string; config: any; disabledAt?: Date | null; disabledReason?: string | null };

interface Db {
  bindings: Binding[];
  repos?: Repo[];
  trackers?: Tracker[];
  deploys?: Deploy[];
}

/** Minimal Prisma `where` matcher for the shapes the service uses. */
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, cond]: [string, any]) => {
    const v = row[k];
    if (k === 'config' && cond?.path) return String(row.config?.[cond.path[0]] ?? '') === cond.equals;
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return cond.in.includes(v);
      if ('not' in cond) return cond.not === null ? v != null : v !== cond.not;
    }
    if (cond === null) return v == null;
    return v === cond;
  });
}

function collection<T extends object>(rows: T[], scope: string | null) {
  const visible = () => rows.filter((r: any) => !scope || r.organizationId === scope);
  return {
    findMany: async ({ where }: any) => visible().filter((r) => matches(r, where)),
    updateMany: async ({ where, data }: any) => {
      let count = 0;
      for (const r of visible()) {
        if (matches(r, where)) {
          Object.assign(r, data);
          count++;
        }
      }
      return { count };
    },
    deleteMany: async ({ where }: any) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r: any = rows[i];
        if ((!scope || r.organizationId === scope) && matches(r, where)) rows.splice(i, 1);
      }
      return { count: before - rows.length };
    },
  };
}

/** In-memory stand-in with RLS semantics (withTenant hides other orgs). */
function fakePrisma(db: Db) {
  const client = (scope: string | null) => {
    const b = db.bindings;
    const base = collection(b, scope);
    return {
      orgGithubInstallation: {
        ...base,
        findUnique: async ({ where }: any) =>
          b.find((r) => r.installationId === where.installationId && (!scope || r.organizationId === scope)) ?? null,
        findFirst: async ({ where }: any) => ((await base.findMany({ where })).length ? { id: 'x' } : null),
        update: async ({ where, data }: any) => {
          const r = b.find((x) => x.installationId === where.installationId)!;
          return Object.assign(r, data);
        },
        upsert: async ({ where, create, update }: any) => {
          const visible = b.find((r) => r.installationId === where.installationId && (!scope || r.organizationId === scope));
          if (visible) return Object.assign(visible, update);
          if (b.some((r) => r.installationId === where.installationId)) {
            throw Object.assign(new Error('unique'), { code: 'P2002' });
          }
          const row = { suspendedAt: null, ...create };
          b.push(row);
          return row;
        },
      },
      connectedRepo: collection((db.repos ??= []), scope),
      trackerTarget: collection((db.trackers ??= []), scope),
      deployTarget: collection((db.deploys ??= []), scope),
    };
  };
  return {
    withTenant: async (orgId: string, fn: (tx: any) => Promise<unknown>) => fn(client(orgId)),
    withSystem: async (fn: (d: any) => Promise<unknown>) =>
      fn({ ...client(null), $transaction: async (inner: (tx: any) => Promise<unknown>) => inner(client(null)) }),
  } as any;
}

const grantFor = (over: Partial<InstallGrantClaims> = {}, now?: number) =>
  signInstallGrant(
    {
      userId: USER,
      orgId: ORG_A,
      orgSlug: 'a',
      projectSlug: '',
      from: 'settings',
      installationId: '555',
      accountLogin: 'acme-gh',
      accountType: 'Organization',
      adminVerified: true,
      ...over,
    },
    now,
  );

const verifiedBinding = (org: string, over: Partial<Binding> = {}): Binding => ({
  organizationId: org,
  installationId: '555',
  accountLogin: null,
  suspendedAt: null,
  verifiedAt: VERIFIED,
  ...over,
});

describe('GitHubInstallationService', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'svc-test-secret';
  });

  describe('assertBound / isBound', () => {
    const svc = new GitHubInstallationService(
      fakePrisma({
        bindings: [
          verifiedBinding(ORG_A),
          verifiedBinding(ORG_A, { installationId: '666', suspendedAt: new Date() }),
          // Backfilled from existing data, never proven: unusable.
          verifiedBinding(ORG_A, { installationId: '777', verifiedAt: null }),
        ],
      }),
    );

    it("allows the owning org, refuses other orgs, suspended, unverified and 'manual'", async () => {
      await expect(svc.assertBound(ORG_A, '555')).resolves.toBeUndefined();
      await expect(svc.assertBound(ORG_B, '555')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.assertBound(ORG_A, '666')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.assertBound(ORG_A, '777')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(svc.assertBound(ORG_A, 'manual')).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe('confirmGrant', () => {
    it('binds the installation as verified + admin-verified for the matching user + org', async () => {
      const db: Db = { bindings: [] };
      const svc = new GitHubInstallationService(fakePrisma(db));
      const g = await svc.confirmGrant(grantFor(), { userId: USER, organizationId: ORG_A });
      expect(g.installationId).toBe('555');
      expect(db.bindings).toEqual([
        expect.objectContaining({
          organizationId: ORG_A,
          installationId: '555',
          accountLogin: 'acme-gh',
          accountType: 'Organization',
          createdByUserId: USER,
          verifiedAt: expect.any(Date),
          adminVerifiedAt: expect.any(Date),
        }),
      ]);
      expect(await svc.isBound(ORG_A, '555')).toBe(true);
    });

    it('refreshes an existing binding of the same org and verifies a backfilled one', async () => {
      const db: Db = { bindings: [verifiedBinding(ORG_A, { accountLogin: 'old', verifiedAt: null })] };
      const svc = new GitHubInstallationService(fakePrisma(db));
      expect(await svc.isBound(ORG_A, '555')).toBe(false);
      await svc.confirmGrant(grantFor({ accountLogin: 'renamed' }), { userId: USER, organizationId: ORG_A });
      expect(db.bindings).toHaveLength(1);
      expect(db.bindings[0]).toMatchObject({ accountLogin: 'renamed', adminVerifiedAt: expect.any(Date) });
      expect(await svc.isBound(ORG_A, '555')).toBe(true);
    });

    it('refuses grants for another user or org', async () => {
      const db: Db = { bindings: [] };
      const svc = new GitHubInstallationService(fakePrisma(db));
      await expect(svc.confirmGrant(grantFor(), { userId: 'someone-else', organizationId: ORG_A })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(svc.confirmGrant(grantFor(), { userId: USER, organizationId: ORG_B })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      expect(db.bindings).toHaveLength(0);
    });

    it('refuses expired, forged and pre-admin-check (v1) grants', async () => {
      const svc = new GitHubInstallationService(fakePrisma({ bindings: [] }));
      const caller = { userId: USER, organizationId: ORG_A };
      await expect(svc.confirmGrant(grantFor({}, Date.now() - 11 * 60 * 1000), caller)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(svc.confirmGrant('garbage', caller)).rejects.toBeInstanceOf(ForbiddenError);
      const [p] = grantFor().split('.');
      await expect(svc.confirmGrant(`${p}.AAAA`, caller)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        svc.confirmGrant(grantFor({ adminVerified: undefined as unknown as true }), caller),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('returns 409 when another org holds an admin-verified binding', async () => {
      const db: Db = { bindings: [verifiedBinding(ORG_B, { adminVerifiedAt: VERIFIED })] };
      const svc = new GitHubInstallationService(fakePrisma(db));
      await expect(svc.confirmGrant(grantFor(), { userId: USER, organizationId: ORG_A })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(db.bindings[0]!.organizationId).toBe(ORG_B);
    });

    it("lets a verified admin re-claim a squatted binding and disables the squatter's rows", async () => {
      const db: Db = {
        // ORG_B bound it before admin checks existed (e.g. a read collaborator).
        bindings: [verifiedBinding(ORG_B, { adminVerifiedAt: null })],
        repos: [
          { id: 'r1', organizationId: ORG_B, projectId: 'pb', installationId: '555', repoId: '1', repoFullName: 'acme/shop' },
          { id: 'r2', organizationId: ORG_B, projectId: 'pc', installationId: '999', repoId: '2', repoFullName: 'b/own' },
        ],
        trackers: [
          { projectId: 'pb', organizationId: ORG_B, adapterId: 'github-issues' },
          { projectId: 'pc', organizationId: ORG_B, adapterId: 'github-issues' },
        ],
        deploys: [{ id: 'd1', organizationId: ORG_B, adapterId: 'github-actions', config: { installationId: '555' } }],
      };
      const svc = new GitHubInstallationService(fakePrisma(db));
      const r = await svc.bind({
        organizationId: ORG_A,
        installationId: '555',
        accountLogin: 'acme-gh',
        accountType: 'Organization',
        createdByUserId: USER,
      });
      expect(r.reclaimedFrom).toBe(ORG_B);
      expect(db.bindings[0]).toMatchObject({ organizationId: ORG_A, adminVerifiedAt: expect.any(Date) });
      expect(await svc.isBound(ORG_A, '555')).toBe(true);
      expect(await svc.isBound(ORG_B, '555')).toBe(false);
      expect(db.repos!.find((x) => x.id === 'r1')).toMatchObject({ disabledReason: 'installation_reclaimed_by_admin' });
      expect(db.repos!.find((x) => x.id === 'r2')!.disabledAt).toBeUndefined();
      expect(db.trackers![0]).toMatchObject({ disabledReason: 'installation_reclaimed_by_admin' });
      expect(db.trackers![1]!.disabledAt).toBeUndefined();
      expect(db.deploys![0]).toMatchObject({ disabledReason: 'installation_reclaimed_by_admin' });
    });
  });

  describe('handleInstallationEvent', () => {
    it('removes bindings on deleted, toggles suspension on suspend/unsuspend', async () => {
      const db: Db = { bindings: [verifiedBinding(ORG_A)] };
      const svc = new GitHubInstallationService(fakePrisma(db));
      await svc.handleInstallationEvent('suspend', '555');
      expect(db.bindings[0]!.suspendedAt).toBeInstanceOf(Date);
      expect(await svc.isBound(ORG_A, '555')).toBe(false);
      await svc.handleInstallationEvent('unsuspend', '555');
      expect(db.bindings[0]!.suspendedAt).toBeNull();
      expect(await svc.isBound(ORG_A, '555')).toBe(true);
      await svc.handleInstallationEvent('deleted', '555');
      expect(db.bindings).toHaveLength(0);
    });

    it('ignores other actions and malformed ids', async () => {
      const db: Db = { bindings: [verifiedBinding(ORG_A)] };
      const svc = new GitHubInstallationService(fakePrisma(db));
      await svc.handleInstallationEvent('created', '555');
      await svc.handleInstallationEvent('deleted', 'undefined');
      expect(db.bindings).toHaveLength(1);
    });
  });

  describe('repository lifecycle webhooks', () => {
    const seed = (): Db => ({
      bindings: [verifiedBinding(ORG_A)],
      repos: [
        { id: 'r1', organizationId: ORG_A, projectId: 'p1', installationId: '555', repoId: '1', repoFullName: 'Acme/Shop' },
        { id: 'r2', organizationId: ORG_A, projectId: 'p2', installationId: '555', repoId: '2', repoFullName: 'acme/blog' },
      ],
      trackers: [
        { projectId: 'p1', organizationId: ORG_A, adapterId: 'github-issues' },
        { projectId: 'p2', organizationId: ORG_A, adapterId: 'github-issues' },
      ],
      deploys: [
        { id: 'd1', organizationId: ORG_A, adapterId: 'github-actions', config: { installationId: '555', repoFullName: 'acme/shop' } },
        { id: 'd2', organizationId: ORG_A, adapterId: 'github-actions', config: { installationId: '555', repoFullName: 'acme/blog' } },
      ],
    });

    it('installation_repositories.removed drops the connected repo + tracker and disables its deploy target', async () => {
      const db = seed();
      const svc = new GitHubInstallationService(fakePrisma(db));
      const n = await svc.handleRepositoriesRemoved('555', [{ id: '1', fullName: 'acme/shop' }]);
      expect(n).toBe(1);
      expect(db.repos!.map((r) => r.id)).toEqual(['r2']);
      expect(db.trackers!.map((t) => t.projectId)).toEqual(['p2']);
      expect(db.deploys!.find((d) => d.id === 'd1')).toMatchObject({ disabledReason: 'repo_removed_from_installation' });
      expect(db.deploys!.find((d) => d.id === 'd2')!.disabledAt).toBeUndefined();
    });

    it('matches removed repos by name when the id differs, and ignores other installations', async () => {
      const db = seed();
      const svc = new GitHubInstallationService(fakePrisma(db));
      expect(await svc.handleRepositoriesRemoved('999', [{ id: '1', fullName: 'acme/shop' }])).toBe(0);
      expect(await svc.handleRepositoriesRemoved('555', [{ id: '42', fullName: 'ACME/BLOG' }])).toBe(1);
      expect(db.repos!.map((r) => r.id)).toEqual(['r1']);
    });

    it('repository.transferred disables connected repos for that repo id', async () => {
      const db = seed();
      const svc = new GitHubInstallationService(fakePrisma(db));
      expect(await svc.handleRepositoryTransferred('1')).toBe(1);
      expect(db.repos!.find((r) => r.id === 'r1')).toMatchObject({ disabledReason: 'repo_transferred' });
      expect(db.trackers!.find((t) => t.projectId === 'p1')).toMatchObject({ disabledReason: 'repo_transferred' });
      expect(db.repos!.find((r) => r.id === 'r2')!.disabledAt).toBeUndefined();
      expect(await svc.handleRepositoryTransferred('abc')).toBe(0);
    });

    it('installation_target.renamed updates the account login', async () => {
      const db = seed();
      const svc = new GitHubInstallationService(fakePrisma(db));
      await svc.handleInstallationTargetRenamed('555', 'acme-renamed');
      expect(db.bindings[0]!.accountLogin).toBe('acme-renamed');
    });
  });
});
