jest.mock('@mergecrew/db', () => ({
  DEMO_PROJECT_SLUG: 'demo-saas',
  seedDemoProject: jest.fn(async () => ({ projectId: 'demo-id' })),
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
}));

import { seedDemoProject } from '@mergecrew/db';
import { NotFoundError, ValidationError } from '@mergecrew/domain';
import { OrgService } from '../src/modules/org/org.service';
import { OrgController } from '../src/modules/org/org.controller';
import type { TelemetryService } from '../src/common/telemetry.service';
import type { TenantContextService } from '../src/common/tenant-context.service';
import type { InvitationService } from '../src/modules/invitation/invitation.service';
import { ORG_A, ORG_B, USER_A, fakePrisma, fakeTenant, matches } from './helpers';

const ORG_C = '33333333-3333-4333-8333-333333333333';
const telemetry = { emit: jest.fn() } as unknown as TelemetryService;
const seed = seedDemoProject as jest.Mock;

let savedSeedFlag: string | undefined;
beforeEach(() => {
  savedSeedFlag = process.env.MERGECREW_SEED_DEMO_PROJECT;
  delete process.env.MERGECREW_SEED_DEMO_PROJECT;
  seed.mockClear();
});
afterEach(() => {
  if (savedSeedFlag === undefined) delete process.env.MERGECREW_SEED_DEMO_PROJECT;
  else process.env.MERGECREW_SEED_DEMO_PROJECT = savedSeedFlag;
});

type MembershipRow = {
  organizationId: string;
  userId: string;
  createdAt: Date;
  lastVisitedAt: Date | null;
  lastVisitedProjectId: string | null;
  organization: { slug: string; deletedAt: Date | null };
};

function membership(
  organizationId: string,
  slug: string,
  createdAt: string,
  extra: Partial<MembershipRow> = {},
): MembershipRow {
  return {
    organizationId,
    userId: USER_A,
    createdAt: new Date(createdAt),
    lastVisitedAt: null,
    lastVisitedProjectId: null,
    organization: { slug, deletedAt: null },
    ...extra,
  };
}

type ProjectRow = {
  id: string;
  organizationId: string;
  slug: string;
  demo: boolean;
  deletedAt: Date | null;
  archivedAt: Date | null;
};

type RunRow = {
  organizationId: string;
  scheduledAt: Date;
  project: ProjectRow;
};

function landingSetup(memberships: MembershipRow[], projects: ProjectRow[], runs: RunRow[] = []) {
  const tx = {
    membership: {
      findMany: jest.fn(async ({ where, orderBy }: any) => {
        const rows = memberships.filter(
          (m) =>
            m.userId === where.userId &&
            (where.organization?.deletedAt !== null || m.organization.deletedAt === null),
        );
        if (orderBy?.createdAt === 'asc') {
          rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        }
        return rows;
      }),
    },
    project: {
      findFirst: jest.fn(async ({ where }: any) => projects.find((p) => matches(p, where)) ?? null),
    },
    dailyRun: {
      findFirst: jest.fn(async ({ where }: any) => {
        const hits = runs
          .filter((r) => (where.organizationId.in as string[]).includes(r.organizationId))
          .filter((r) => matches(r.project, where.project))
          .sort((a, b) => b.scheduledAt.getTime() - a.scheduledAt.getTime());
        return hits[0] ?? null;
      }),
    },
  };
  const svc = new OrgService(fakePrisma(tx), fakeTenant(), telemetry);
  return { svc, tx };
}

function project(id: string, organizationId: string, slug: string, extra: Partial<ProjectRow> = {}) {
  return { id, organizationId, slug, demo: false, deletedAt: null, archivedAt: null, ...extra };
}

describe('landing: where the signed-in root sends the user', () => {
  it('lands on the last visited org and project, not the oldest membership', async () => {
    const real = project('p-real', ORG_B, 'web-app');
    const { svc } = landingSetup(
      [
        membership(ORG_A, 'older-org', '2026-11-01T00:00:00Z', {
          lastVisitedAt: new Date('2026-11-20T00:00:00Z'),
        }),
        membership(ORG_B, 'newer-org', '2026-11-25T00:00:00Z', {
          lastVisitedAt: new Date('2026-12-01T00:00:00Z'),
          lastVisitedProjectId: 'p-real',
        }),
      ],
      [real],
    );
    await expect(svc.landingFor(USER_A)).resolves.toEqual({
      orgSlug: 'newer-org',
      projectSlug: 'web-app',
      reason: 'last_visit',
    });
  });

  it('falls back to the org home when the remembered project is gone', async () => {
    const deleted = project('p-gone', ORG_A, 'old-app', { deletedAt: new Date() });
    const archived = project('p-arch', ORG_B, 'parked', { archivedAt: new Date() });
    const { svc } = landingSetup(
      [
        membership(ORG_A, 'org-a', '2026-11-01T00:00:00Z', {
          lastVisitedAt: new Date('2026-12-01T00:00:00Z'),
          lastVisitedProjectId: 'p-gone',
        }),
      ],
      [deleted, archived],
    );
    await expect(svc.landingFor(USER_A)).resolves.toEqual({
      orgSlug: 'org-a',
      projectSlug: null,
      reason: 'last_visit',
    });

    const second = landingSetup(
      [
        membership(ORG_B, 'org-b', '2026-11-01T00:00:00Z', {
          lastVisitedAt: new Date(),
          lastVisitedProjectId: 'p-arch',
        }),
      ],
      [archived],
    );
    await expect(second.svc.landingFor(USER_A)).resolves.toMatchObject({
      orgSlug: 'org-b',
      projectSlug: null,
    });
  });

  it('never lands on a project from another org, even if the id matches', async () => {
    const foreign = project('p-foreign', ORG_C, 'secret');
    const { svc } = landingSetup(
      [
        membership(ORG_A, 'org-a', '2026-11-01T00:00:00Z', {
          lastVisitedAt: new Date(),
          lastVisitedProjectId: 'p-foreign',
        }),
      ],
      [foreign],
    );
    await expect(svc.landingFor(USER_A)).resolves.toMatchObject({
      orgSlug: 'org-a',
      projectSlug: null,
    });
  });

  it('skips deleted orgs', async () => {
    const { svc } = landingSetup(
      [
        membership(ORG_A, 'deleted-org', '2026-11-01T00:00:00Z', {
          lastVisitedAt: new Date(),
          organization: { slug: 'deleted-org', deletedAt: new Date() },
        }),
        membership(ORG_B, 'live-org', '2026-11-02T00:00:00Z'),
      ],
      [],
    );
    await expect(svc.landingFor(USER_A)).resolves.toMatchObject({ orgSlug: 'live-org' });
  });

  it('without visits, picks the org and project with the latest real run, ignoring demos', async () => {
    const demoA = project('p-demo-a', ORG_A, 'demo-saas', { demo: true });
    const realB = project('p-real-b', ORG_B, 'web-app');
    const { svc } = landingSetup(
      [
        membership(ORG_A, 'older-org', '2026-11-01T00:00:00Z'),
        membership(ORG_B, 'busy-org', '2026-11-25T00:00:00Z'),
      ],
      [demoA, realB],
      [
        { organizationId: ORG_A, scheduledAt: new Date('2026-12-02T00:00:00Z'), project: demoA },
        { organizationId: ORG_B, scheduledAt: new Date('2026-12-01T00:00:00Z'), project: realB },
      ],
    );
    await expect(svc.landingFor(USER_A)).resolves.toEqual({
      orgSlug: 'busy-org',
      projectSlug: 'web-app',
      reason: 'recent_activity',
    });
  });

  it('with no visits and no runs, lands on the oldest membership', async () => {
    const { svc } = landingSetup(
      [
        membership(ORG_B, 'second', '2026-11-25T00:00:00Z'),
        membership(ORG_A, 'first', '2026-11-01T00:00:00Z'),
      ],
      [],
    );
    await expect(svc.landingFor(USER_A)).resolves.toEqual({
      orgSlug: 'first',
      projectSlug: null,
      reason: 'first_org',
    });
  });

  it('returns no org for a user without memberships', async () => {
    const { svc } = landingSetup([], []);
    await expect(svc.landingFor(USER_A)).resolves.toEqual({
      orgSlug: null,
      projectSlug: null,
      reason: 'no_orgs',
    });
  });
});

describe('recordVisit', () => {
  function visitSetup(projects: ProjectRow[]) {
    const tx = {
      project: {
        findFirst: jest.fn(async ({ where }: any) => projects.find((p) => matches(p, where)) ?? null),
      },
      membership: { updateMany: jest.fn(async () => ({ count: 1 })) },
    };
    return { svc: new OrgService(fakePrisma(tx), fakeTenant(), telemetry), tx };
  }

  it('remembers the org and project for the calling member only', async () => {
    const { svc, tx } = visitSetup([project('p1', ORG_A, 'web-app')]);
    await svc.recordVisit('web-app');
    const call = tx.membership.updateMany.mock.calls[0]![0] as any;
    expect(call.where).toEqual({ organizationId: ORG_A, userId: USER_A });
    expect(call.data.lastVisitedProjectId).toBe('p1');
    expect(call.data.lastVisitedAt).toBeInstanceOf(Date);
  });

  it('an org-level page keeps the remembered project', async () => {
    const { svc, tx } = visitSetup([]);
    await svc.recordVisit(null);
    const call = tx.membership.updateMany.mock.calls[0]![0] as any;
    expect(call.data).not.toHaveProperty('lastVisitedProjectId');
    expect(call.data.lastVisitedAt).toBeInstanceOf(Date);
  });

  it('ignores project slugs that are not live in this org', async () => {
    const { svc, tx } = visitSetup([
      project('p-other', ORG_B, 'web-app'),
      project('p-del', ORG_A, 'gone', { deletedAt: new Date() }),
    ]);
    await svc.recordVisit('web-app');
    await svc.recordVisit('gone');
    for (const [arg] of tx.membership.updateMany.mock.calls as any[]) {
      expect(arg.data).not.toHaveProperty('lastVisitedProjectId');
    }
  });

  it('API-key calls are not recorded as visits', async () => {
    const recordVisit = jest.fn();
    const tenant = {
      user: () => ({ userId: USER_A, apiKeyId: 'key-1' }),
    } as unknown as TenantContextService;
    const ctrl = new OrgController(
      { recordVisit } as unknown as OrgService,
      tenant,
      telemetry,
      {} as InvitationService,
    );
    await ctrl.visit('org-a', { projectSlug: 'web-app' });
    expect(recordVisit).not.toHaveBeenCalled();
  });
});

describe('demo project is opt-in', () => {
  function createSetup() {
    const tx = {
      organization: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: ORG_A, ...data })),
      },
      membership: { create: jest.fn(async () => ({})), count: jest.fn(async () => 0) },
      runnerProfile: { create: jest.fn(async () => ({})) },
    };
    return new OrgService(fakePrisma(tx), fakeTenant(), telemetry);
  }

  it('creating an org does not seed a demo by default', async () => {
    await createSetup().create(USER_A, 'Acme', 'acme');
    expect(seed).not.toHaveBeenCalled();
  });

  it('seeds the demo when the creator asks for it', async () => {
    await createSetup().create(USER_A, 'Acme', 'acme', { includeDemo: true });
    expect(seed).toHaveBeenCalledTimes(1);
    expect(seed.mock.calls[0]![1]).toBe(ORG_A);
  });

  it('the server kill switch still wins', async () => {
    process.env.MERGECREW_SEED_DEMO_PROJECT = '0';
    await createSetup().create(USER_A, 'Acme', 'acme', { includeDemo: true });
    expect(seed).not.toHaveBeenCalled();
  });

  it('the controller only passes includeDemo for an explicit true', async () => {
    const create = jest.fn(async () => ({}));
    const ctrl = new OrgController(
      { create } as unknown as OrgService,
      fakeTenant(),
      telemetry,
      {} as InvitationService,
    );
    await ctrl.create({ name: 'Acme', slug: 'acme' });
    await ctrl.create({ name: 'Acme', slug: 'acme', includeDemo: 'yes' as unknown as boolean });
    await ctrl.create({ name: 'Acme', slug: 'acme', includeDemo: true });
    expect((create.mock.calls as any[]).map((c) => c[3])).toEqual([
      { includeDemo: false },
      { includeDemo: false },
      { includeDemo: true },
    ]);
  });
});

describe('adding and deleting the demo project', () => {
  function demoSetup(projects: ProjectRow[]) {
    const tx = {
      project: {
        findFirst: jest.fn(async ({ where }: any) => projects.find((p) => matches(p, where)) ?? null),
        update: jest.fn(async ({ where, data }: any) => {
          const p = projects.find((x) => x.id === where.id)!;
          Object.assign(p, data);
          return p;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hits = projects.filter((p) => matches(p, where));
          for (const p of hits) Object.assign(p, data);
          return { count: hits.length };
        }),
      },
    };
    return { svc: new OrgService(fakePrisma(tx), fakeTenant(), telemetry), tx, projects };
  }

  it('adds the demo to an org that has none', async () => {
    const { svc } = demoSetup([]);
    await expect(svc.addDemoProject()).resolves.toEqual({ slug: 'demo-saas' });
    expect(seed).toHaveBeenCalledWith(expect.anything(), ORG_A);
  });

  it('brings back a previously deleted demo', async () => {
    const { svc, projects } = demoSetup([
      project('p-demo', ORG_A, 'demo-saas', { demo: true, deletedAt: new Date() }),
    ]);
    await svc.addDemoProject();
    expect(projects[0]!.deletedAt).toBeNull();
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it('refuses when a real project already uses the demo slug', async () => {
    const { svc } = demoSetup([project('p-mine', ORG_A, 'demo-saas')]);
    await expect(svc.addDemoProject()).rejects.toBeInstanceOf(ValidationError);
    expect(seed).not.toHaveBeenCalled();
  });

  it('refuses when demos are turned off on the server', async () => {
    process.env.MERGECREW_SEED_DEMO_PROJECT = '0';
    const { svc } = demoSetup([]);
    await expect(svc.addDemoProject()).rejects.toBeInstanceOf(ValidationError);
    expect(seed).not.toHaveBeenCalled();
  });

  it('deleting only soft-deletes demo projects in this org', async () => {
    const { svc, projects } = demoSetup([
      project('p-demo', ORG_A, 'demo-saas', { demo: true }),
      project('p-real', ORG_A, 'web-app'),
      project('p-other-demo', ORG_B, 'demo-saas', { demo: true }),
    ]);
    await expect(svc.deleteDemoProject()).resolves.toEqual({ deleted: 1 });
    expect(projects.find((p) => p.id === 'p-demo')!.deletedAt).toBeInstanceOf(Date);
    expect(projects.find((p) => p.id === 'p-real')!.deletedAt).toBeNull();
    expect(projects.find((p) => p.id === 'p-other-demo')!.deletedAt).toBeNull();
  });

  it('deleting when there is no demo is a 404', async () => {
    const { svc } = demoSetup([project('p-real', ORG_A, 'web-app')]);
    await expect(svc.deleteDemoProject()).rejects.toBeInstanceOf(NotFoundError);
  });
});
