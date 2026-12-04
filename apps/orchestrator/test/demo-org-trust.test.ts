/**
 * Quickstart regression: the seeded demo org's runner profile must
 * survive the orchestrator's boot-time trust sweep.
 *
 * The seed used to create the demo org with a random id and write
 * `instance_builtin` for it. Trust is keyed on org UUID (ADR-0006), so
 * the orchestrator's `downgradeUntrustedBuiltinProfiles` reset that row
 * to `none` about a second after the seed ran, and "Run now" on the
 * compose stack was refused. The demo org now has a fixed id that
 * `docker-compose.full.yml` trusts by default, and the seed only writes
 * `instance_builtin` when the org is actually trusted.
 *
 * Integration test against the real Postgres (DATABASE_URL).
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { buildClientForUrl, DEMO_ORG_ID, ensureDemoOrg, isOrgIdTrustedByEnv } from '@mergecrew/db';
import { isTrustedOrgId } from '@mergecrew/domain';
import { downgradeUntrustedBuiltinProfiles } from '../src/runner-trust.js';
import { integrationEnv } from './integration-env.js';

const env = integrationEnv({ db: true });

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const PREFIX = `demo-trust-${Date.now()}`;
const created: string[] = [];
const logger = { warn: () => {}, info: () => {} };

const KEYS = ['MERGECREW_TRUSTED_ORG_IDS', 'MERGECREW_OWNER_ORG_ID'] as const;
const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

afterAll(async () => {
  if (!env.ready) return;
  if (created.length > 0) {
    await prisma.runnerProfile.deleteMany({ where: { organizationId: { in: created } } });
    await prisma.organization.deleteMany({ where: { id: { in: created } } });
  }
  await prisma.$disconnect();
});

async function kindOf(organizationId: string): Promise<string | undefined> {
  const row = await prisma.runnerProfile.findUnique({ where: { organizationId } });
  return row?.kind;
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

env.describe('seeded demo org vs the boot-time trust sweep', () => {
  it('a trusted demo org keeps instance_builtin after the sweep', async () => {
    const id = randomUUID();
    created.push(id);
    process.env.MERGECREW_OWNER_ORG_ID = id;

    const seeded = await ensureDemoOrg(prisma, { slug: `${PREFIX}-trusted`, id, env: process.env });
    expect(seeded.organization.id).toBe(id);
    expect(seeded.runnerKind).toBe('instance_builtin');

    await downgradeUntrustedBuiltinProfiles(prisma, logger);
    await tick(1200);
    expect(await kindOf(id)).toBe('instance_builtin');
  });

  it('an untrusted demo org is seeded as none instead of a row the sweep would reset', async () => {
    const id = randomUUID();
    created.push(id);
    const logs: string[] = [];

    const seeded = await ensureDemoOrg(prisma, {
      slug: `${PREFIX}-untrusted`,
      id,
      env: process.env,
      log: (m) => logs.push(m),
    });
    expect(seeded.runnerKind).toBe('none');
    expect(logs.join('\n')).toMatch(/MERGECREW_OWNER_ORG_ID/);

    const before = await kindOf(id);
    await downgradeUntrustedBuiltinProfiles(prisma, logger);
    expect(await kindOf(id)).toBe(before);
  });

  it('re-seeding after the org becomes trusted upgrades none, but keeps a kind the operator chose', async () => {
    const id = randomUUID();
    created.push(id);
    const slug = `${PREFIX}-later`;
    await ensureDemoOrg(prisma, { slug, id, env: process.env });
    expect(await kindOf(id)).toBe('none');

    process.env.MERGECREW_OWNER_ORG_ID = id;
    await ensureDemoOrg(prisma, { slug, env: process.env });
    expect(await kindOf(id)).toBe('instance_builtin');

    await prisma.runnerProfile.update({ where: { organizationId: id }, data: { kind: 'agent' } });
    await ensureDemoOrg(prisma, { slug, env: process.env });
    await downgradeUntrustedBuiltinProfiles(prisma, logger);
    expect(await kindOf(id)).toBe('agent');
  });
});

env.describe('compose trial stack trusts the seeded demo org', () => {
  it('docker-compose.full.yml defaults MERGECREW_OWNER_ORG_ID to DEMO_ORG_ID', () => {
    const compose = readFileSync(
      fileURLToPath(new URL('../../../docker-compose.full.yml', import.meta.url)),
      'utf8',
    );
    const m = compose.match(/MERGECREW_OWNER_ORG_ID:\s*'\$\{MERGECREW_OWNER_ORG_ID:-([^}]*)\}'/);
    expect(m?.[1]).toBe(DEMO_ORG_ID);
    expect(isTrustedOrgId(DEMO_ORG_ID, { MERGECREW_OWNER_ORG_ID: m?.[1] })).toBe(true);
  });

  it("the seed's trust check agrees with the domain allowlist", () => {
    const a = randomUUID();
    const b = randomUUID();
    const cases: Record<string, string | undefined>[] = [
      {},
      { MERGECREW_OWNER_ORG_ID: a },
      { MERGECREW_OWNER_ORG_ID: a.toUpperCase() },
      { MERGECREW_TRUSTED_ORG_IDS: ` ${b} , ${a} ` },
      { MERGECREW_TRUSTED_ORG_IDS: b },
      { MERGECREW_TRUSTED_ORG_IDS: 'demo', MERGECREW_OWNER_ORG_ID: 'demo' },
    ];
    for (const env of cases) {
      expect(isOrgIdTrustedByEnv(a, env)).toBe(isTrustedOrgId(a, env));
    }
  });
});
