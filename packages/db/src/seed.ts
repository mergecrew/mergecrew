/* eslint-disable no-console */
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { seedDemoProject } from './demo-project-seed.js';
import { ensureDemoOrg } from './demo-org-seed.js';
import { seedModelPrices } from './model-prices-seed.js';

// Prisma 7 (#794): the seed runs against the migrator-shaped URL so
// it can bypass RLS for cross-tenant data (demo org + user). Same
// fallback chain as `getSystemPrisma()` in client.ts.
const seedUrl =
  process.env.DATABASE_SYSTEM_URL ??
  process.env.DATABASE_MIGRATE_URL ??
  process.env.DATABASE_URL;
if (!seedUrl) {
  throw new Error('seed: DATABASE_URL or DATABASE_MIGRATE_URL is required');
}
const prisma = new PrismaClient({
  adapter: new PrismaPg(seedUrl),
});
const API_KEY_PREFIX = 'mc_live_';

async function main() {
  console.log('[seed] Starting seed…');

  // Price table: the built-in price list (model-prices.ts). Changed
  // prices get a new row with their own effective date; existing rows
  // are never rewritten.
  const priceSeed = await seedModelPrices(prisma);
  console.log(
    `[seed] Price rows: ${priceSeed.inserted.length} inserted, ${priceSeed.unchanged.length} unchanged.`,
  );
  for (const c of priceSeed.conflicts) {
    console.warn(`[seed] Price row ${c} already exists with different prices; give the change a new effectiveAt.`);
  }

  // Demo org for local dev.
  // Fixed id (DEMO_ORG_ID) + a runner profile that matches the current
  // trust env — see demo-org-seed.ts. docker-compose.full.yml defaults
  // MERGECREW_OWNER_ORG_ID to DEMO_ORG_ID, so the trial stack can run
  // the demo on the built-in runner without any settings changes.
  const demo = await ensureDemoOrg(prisma, { log: (msg) => console.log(`[seed] ${msg}`) });
  const demoOrg = demo.organization;

  const demoUser = await prisma.user.upsert({
    where: { email: 'demo@mergecrew.local' },
    update: {},
    create: {
      email: 'demo@mergecrew.local',
      name: 'Demo User',
      defaultOrgId: demoOrg.id,
    },
  });

  await prisma.membership.upsert({
    where: { organizationId_userId: { organizationId: demoOrg.id, userId: demoUser.id } },
    update: {},
    create: {
      organizationId: demoOrg.id,
      userId: demoUser.id,
      role: 'owner',
    },
  });

  console.log(
    `[seed] Demo org "${demoOrg.slug}" (runner: ${demo.runnerKind}) + user "${demoUser.email}" ready.`,
  );

  // The demo org's project ships **paused** for the read-only sandbox UX
  // (#437). Two env flags flip it into "runnable" against the stub agent
  // backend — neither hits a real provider, both short-circuit before
  // any outbound call:
  //   1. MERGECREW_DEMO_MODE=1 (#372, V2.ag) — the operator's no-creds
  //      click-to-run local dev experience. Default in
  //      `docker-compose.full.yml`.
  //   2. MERGECREW_AGENT_STUB=1 + MERGECREW_E2E_LOCAL_API_KEY (#228) —
  //      the local-stack e2e harness.
  const wireStubExecution =
    process.env.MERGECREW_DEMO_MODE === '1' ||
    Boolean(process.env.MERGECREW_AGENT_STUB === '1' && process.env.MERGECREW_E2E_LOCAL_API_KEY);

  await seedDemoProject(prisma, demoOrg.id, {
    wireStubExecution,
    log: (msg) => console.log(`[seed] ${msg}`),
  });

  // Optional: pre-issue an API key whose plaintext matches
  // MERGECREW_E2E_LOCAL_API_KEY. The local-stack e2e (#228) sets this
  // before bringing up compose so the harness CLI can hit the API
  // without going through the OAuth dev-auto-login path.
  //
  // The token must start with `mc_live_`; we store only its sha256.
  const e2eToken = process.env.MERGECREW_E2E_LOCAL_API_KEY;
  if (e2eToken) {
    if (!e2eToken.startsWith(API_KEY_PREFIX)) {
      console.error(`[seed] MERGECREW_E2E_LOCAL_API_KEY must start with "${API_KEY_PREFIX}"`);
      process.exit(1);
    }
    const tokenHash = createHash('sha256').update(e2eToken).digest('hex');
    await prisma.apiKey.upsert({
      where: { tokenHash },
      update: {},
      create: {
        organizationId: demoOrg.id,
        name: 'e2e-local',
        tokenHash,
        prefix: e2eToken.slice(0, API_KEY_PREFIX.length + 4),
        role: 'operator',
        createdByUserId: demoUser.id,
      },
    });
    console.log(`[seed] e2e-local API key registered (role=operator).`);
  }

  console.log('[seed] Done.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
