/**
 * Cross-tenant RLS regression test (V1.0 exit criterion, #6).
 *
 * The runtime app role (`mergecrew_app`) does NOT bypass RLS, while the
 * superuser / migrator roles do. So this test connects through *two*
 * separate PrismaClients:
 *
 *   - migratorClient: privileged, used to create + delete the test orgs.
 *   - appClient:      RLS-enforced, used for the actual cross-tenant
 *                     visibility assertions. This is what the prod
 *                     api/runner/orchestrator services use at runtime.
 *
 * The test fails (loudly) if RLS is dormant — e.g. if someone points the
 * runtime URL at a superuser, or drops a `using (...)` from a policy.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

function appUrl(): string {
  if (process.env.DATABASE_APP_URL) return process.env.DATABASE_APP_URL;
  // Fallback: rewrite DATABASE_URL's user/password to the app role. The
  // bootstrap SQL in infra/sql/init/00-roles.sql provisions the role with
  // password 'mergecrew_app' in dev + CI, so the rewrite is safe there.
  const base = process.env.DATABASE_URL ?? '';
  return base.replace(/^postgresql:\/\/[^@]+@/, 'postgresql://mergecrew_app:mergecrew_app@');
}

function migratorUrl(): string {
  if (process.env.DATABASE_MIGRATE_URL) return process.env.DATABASE_MIGRATE_URL;
  return process.env.DATABASE_URL ?? '';
}

function systemUrl(): string {
  if (process.env.DATABASE_SYSTEM_URL) return process.env.DATABASE_SYSTEM_URL;
  // Same rewrite as appUrl(): 00-roles.sql provisions `mergecrew_system`
  // with password 'mergecrew_system' in dev + CI.
  const base = process.env.DATABASE_URL ?? '';
  return base.replace(/^postgresql:\/\/[^@]+@/, 'postgresql://mergecrew_system:mergecrew_system@');
}

// Prisma 7 (#794): connection URL goes into the adapter, not a
// `datasources` block. The split between migrator + app clients
// stays — same RLS verification posture.
const migratorClient = new PrismaClient({
  adapter: new PrismaPg(migratorUrl()),
});
const appClient = new PrismaClient({
  adapter: new PrismaPg(appUrl()),
});
// The runtime cross-tenant client (getSystemPrisma / DATABASE_SYSTEM_URL).
const systemClient = new PrismaClient({
  adapter: new PrismaPg(systemUrl()),
});
let systemRoleExists = false;
// Needs Postgres; reported as skipped without DATABASE_URL (#903), like
// run-task-backfill.test.ts.
const hasDb = Boolean(process.env.DATABASE_URL);

const ORG_A_SLUG = `rls-test-a-${Date.now()}`;
const ORG_B_SLUG = `rls-test-b-${Date.now()}`;
let orgAId = '';
let orgBId = '';
let projectAId = '';
let projectBId = '';

beforeAll(async () => {
  if (!hasDb) return;
  const orgA = await migratorClient.organization.create({
    data: { slug: ORG_A_SLUG, name: 'RLS Test A' },
  });
  const orgB = await migratorClient.organization.create({
    data: { slug: ORG_B_SLUG, name: 'RLS Test B' },
  });
  orgAId = orgA.id;
  orgBId = orgB.id;

  const projectA = await migratorClient.project.create({
    data: { organizationId: orgAId, slug: 'a-only', name: 'A only' },
  });
  const projectB = await migratorClient.project.create({
    data: { organizationId: orgBId, slug: 'b-only', name: 'B only' },
  });
  projectAId = projectA.id;
  projectBId = projectB.id;

  const roles = await migratorClient.$queryRaw<Array<{ n: number }>>`
    select count(*)::int as n from pg_roles where rolname = 'mergecrew_system'`;
  systemRoleExists = (roles[0]?.n ?? 0) > 0;
});

afterAll(async () => {
  if (!hasDb) return;
  // Eval tables have no FK to organizations, so clean them up explicitly.
  const orgIds = [orgAId, orgBId].filter(Boolean);
  if (orgIds.length) {
    await migratorClient.evalAbRun.deleteMany({ where: { organizationId: { in: orgIds } } }).catch(() => {});
    await migratorClient.evalRun.deleteMany({ where: { organizationId: { in: orgIds } } }).catch(() => {});
  }
  // Cascade through the FKs — projects/memberships/etc. are deleted with the org.
  if (orgAId) {
    await migratorClient.organization.delete({ where: { id: orgAId } }).catch(() => {});
  }
  if (orgBId) {
    await migratorClient.organization.delete({ where: { id: orgBId } }).catch(() => {});
  }
  await migratorClient.$disconnect();
  await appClient.$disconnect();
  await systemClient.$disconnect();
});

async function withAppTenant<T>(orgId: string, fn: (tx: any) => Promise<T>): Promise<T> {
  return appClient.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`select set_config('app.org_id', $1, true)`, orgId);
    return fn(tx);
  });
}

describe.skipIf(!hasDb)('RLS: cross-tenant isolation (V1.0 exit criterion)', () => {
  it('migrator role sees both orgs (sanity — RLS is bypassed for the migrator)', async () => {
    const orgs = await migratorClient.organization.findMany({
      where: { slug: { in: [ORG_A_SLUG, ORG_B_SLUG] } },
      select: { slug: true },
    });
    expect(orgs.map((o) => o.slug).sort()).toEqual([ORG_A_SLUG, ORG_B_SLUG].sort());
  });

  it('within withTenant(orgA) the app role sees ONLY orgA projects', async () => {
    const visible = await withAppTenant(orgAId, async (tx) =>
      tx.project.findMany({ where: { id: { in: [projectAId, projectBId] } } }),
    );
    expect(visible.map((p: any) => p.id)).toEqual([projectAId]);
  });

  it('within withTenant(orgB) the app role sees ONLY orgB projects', async () => {
    const visible = await withAppTenant(orgBId, async (tx) =>
      tx.project.findMany({ where: { id: { in: [projectAId, projectBId] } } }),
    );
    expect(visible.map((p: any) => p.id)).toEqual([projectBId]);
  });

  it('within withTenant(orgA) the app role CANNOT update an orgB project', async () => {
    // RLS WITH CHECK on tenant_isolation rejects writes that would land
    // outside the active tenant. Prisma surfaces this as a "no rows
    // affected" updateMany count, not an exception.
    const r = await withAppTenant(orgAId, async (tx) =>
      tx.project.updateMany({
        where: { id: projectBId },
        data: { name: 'should not happen' },
      }),
    );
    expect(r.count).toBe(0);
  });

  it('without setting app.org_id at all, app-role queries fail (uuid cast)', async () => {
    // Stronger than "returns zero rows": the policy's
    // `(current_setting('app.org_id', true))::uuid` cast errors on the empty
    // default, which means a missing tenant context fails loudly at query
    // time. Either outcome (error / empty result) preserves isolation; this
    // assertion locks in the stricter "fail closed" behavior.
    await expect(
      appClient.project.findMany({ where: { id: { in: [projectAId, projectBId] } } }),
    ).rejects.toThrow(/uuid/);
  });

  it('within withTenant(orgA) the app role CANNOT insert into orgB', async () => {
    // The WITH CHECK on the policy forbids inserting rows whose
    // organization_id does not equal app.org_id. Postgres raises a
    // permission/policy violation.
    await expect(
      withAppTenant(orgAId, async (tx) =>
        tx.project.create({
          data: {
            organizationId: orgBId,
            slug: `evil-${Date.now()}`,
            name: 'should be rejected',
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it('runner_profile: cross-org read + write blocked under RLS', async () => {
    // Seed one row per org through the migrator (bypasses RLS).
    // Note: orgs created in beforeAll() did not exist at migration time
    // so the backfill did not run for them — that's expected.
    await migratorClient.runnerProfile.upsert({
      where: { organizationId: orgAId },
      create: { organizationId: orgAId, kind: 'instance_builtin' },
      update: {},
    });
    await migratorClient.runnerProfile.upsert({
      where: { organizationId: orgBId },
      create: { organizationId: orgBId, kind: 'none' },
      update: {},
    });

    // Under tenant A, B's profile must not be visible.
    const visibleAsA = await withAppTenant(orgAId, async (tx) =>
      tx.runnerProfile.findMany({ where: { organizationId: orgBId } }),
    );
    expect(visibleAsA).toEqual([]);

    // Under tenant A, attempting to update B's profile must affect zero rows.
    const updated = await withAppTenant(orgAId, async (tx) =>
      tx.runnerProfile.updateMany({
        where: { organizationId: orgBId },
        data: { kind: 'agent' },
      }),
    );
    expect(updated.count).toBe(0);
  });

  it('runner_agent: cross-org read + write blocked under RLS', async () => {
    // Create one agent per org through the migrator (bypasses RLS).
    const seededAgentB = await migratorClient.runnerAgent.create({
      data: {
        organizationId: orgBId,
        name: 'b-agent',
        tokenHash: `tokenhash-b-${Date.now()}`,
        prefix: `mca_${ORG_B_SLUG.slice(0, 6)}_xxxxxx`,
      },
    });

    // Under tenant A, B's agent must not be visible.
    const visibleAgents = await withAppTenant(orgAId, async (tx) =>
      tx.runnerAgent.findMany({ where: { id: seededAgentB.id } }),
    );
    expect(visibleAgents).toEqual([]);

    // Under tenant A, attempt to insert an agent into B's org must fail.
    await expect(
      withAppTenant(orgAId, async (tx) =>
        tx.runnerAgent.create({
          data: {
            organizationId: orgBId,
            name: 'evil',
            tokenHash: `evil-${Date.now()}`,
            prefix: 'mca_xxxxxx_xxxxxx',
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it('eval_runs / eval_ab_runs / eval_cases: cross-org read + write blocked under RLS', async () => {
    // Seed through the migrator (bypasses RLS).
    const runA = await migratorClient.evalRun.create({
      data: { organizationId: orgAId, source: 'cli' },
    });
    const runB = await migratorClient.evalRun.create({
      data: { organizationId: orgBId, source: 'cli' },
    });
    const abB = await migratorClient.evalAbRun.create({
      data: {
        organizationId: orgBId,
        profileAId: runB.id,
        profileBId: runB.id,
        runAId: runB.id,
        runBId: runB.id,
      },
    });
    const caseB = await migratorClient.evalCase.create({
      data: { evalRunId: runB.id, fixtureId: 'rls-fixture', status: 'pass' },
    });

    // Reads: tenant A sees its own run and nothing of B's.
    const runsAsA = await withAppTenant(orgAId, async (tx) =>
      tx.evalRun.findMany({ where: { id: { in: [runA.id, runB.id] } } }),
    );
    expect(runsAsA.map((r: any) => r.id)).toEqual([runA.id]);
    const abAsA = await withAppTenant(orgAId, async (tx) =>
      tx.evalAbRun.findMany({ where: { id: abB.id } }),
    );
    expect(abAsA).toEqual([]);
    const casesAsA = await withAppTenant(orgAId, async (tx) =>
      tx.evalCase.findMany({ where: { id: caseB.id } }),
    );
    expect(casesAsA).toEqual([]);

    // Writes: updates of B's rows affect nothing; inserts into B fail.
    const updated = await withAppTenant(orgAId, async (tx) =>
      tx.evalRun.updateMany({ where: { id: runB.id }, data: { passCount: 99 } }),
    );
    expect(updated.count).toBe(0);
    await expect(
      withAppTenant(orgAId, async (tx) =>
        tx.evalRun.create({ data: { organizationId: orgBId, source: 'cli' } }),
      ),
    ).rejects.toThrow();
    await expect(
      withAppTenant(orgAId, async (tx) =>
        tx.evalAbRun.create({
          data: {
            organizationId: orgBId,
            profileAId: runB.id,
            profileBId: runB.id,
            runAId: runB.id,
            runBId: runB.id,
          },
        }),
      ),
    ).rejects.toThrow();
    // eval_cases is scoped through its parent run.
    await expect(
      withAppTenant(orgAId, async (tx) =>
        tx.evalCase.create({
          data: { evalRunId: runB.id, fixtureId: 'evil', status: 'pass' },
        }),
      ),
    ).rejects.toThrow();

    // The tenant's own eval writes keep working.
    const ownCase = await withAppTenant(orgAId, async (tx) =>
      tx.evalCase.create({ data: { evalRunId: runA.id, fixtureId: 'own', status: 'pass' } }),
    );
    expect(ownCase.evalRunId).toBe(runA.id);

    // No tenant context at all fails closed, like every other tenant table.
    await expect(
      appClient.evalRun.findMany({ where: { id: { in: [runA.id, runB.id] } } }),
    ).rejects.toThrow(/uuid/);
  });
});

describe.skipIf(!hasDb)('mergecrew_system role (DATABASE_SYSTEM_URL)', () => {
  it('bypasses RLS for cross-tenant reads', async (ctx) => {
    if (!systemRoleExists) ctx.skip();
    const orgs = await systemClient.organization.findMany({
      where: { slug: { in: [ORG_A_SLUG, ORG_B_SLUG] } },
      select: { slug: true },
    });
    expect(orgs.map((o) => o.slug).sort()).toEqual([ORG_A_SLUG, ORG_B_SLUG].sort());
  });

  it('has DML on tenant tables', async (ctx) => {
    if (!systemRoleExists) ctx.skip();
    const r = await systemClient.project.updateMany({
      where: { id: { in: [projectAId, projectBId] } },
      data: { description: 'touched by system role' },
    });
    expect(r.count).toBe(2);
  });

  it('is not a superuser and owns no tables', async (ctx) => {
    if (!systemRoleExists) ctx.skip();
    const rows = await systemClient.$queryRaw<
      Array<{ superuser: boolean; bypassrls: boolean; owned: number }>
    >`
      select r.rolsuper as superuser,
             r.rolbypassrls as bypassrls,
             (select count(*)::int from pg_tables t where t.tableowner = r.rolname) as owned
        from pg_roles r
       where r.rolname = current_user`;
    expect(rows[0]).toEqual({ superuser: false, bypassrls: true, owned: 0 });
  });

  it('cannot change schema or RLS policies', async (ctx) => {
    if (!systemRoleExists) ctx.skip();
    await expect(
      systemClient.$executeRawUnsafe('alter table eval_runs disable row level security'),
    ).rejects.toThrow(/owner/);
    await expect(
      systemClient.$executeRawUnsafe('drop policy tenant_isolation on projects'),
    ).rejects.toThrow(/owner/);
    await expect(
      systemClient.$executeRawUnsafe('create table rls_test_should_not_exist (id int)'),
    ).rejects.toThrow(/permission denied/);
  });
});
