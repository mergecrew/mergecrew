jest.mock('@mergecrew/db', () => ({
  seedDemoProject: jest.fn(),
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn(),
  // The real run readiness loader, over the in-memory store below.
  ...jest.requireActual('@mergecrew/db/run-readiness'),
  DEFAULT_MONTHLY_SPEND_LIMIT_USD: 100,
  orgSpendLimitStatus: jest.fn(async () => ({ reached: false })),
  spendLimitReachedMessage: jest.fn(),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({ getGitHubAppCredentials: jest.fn(() => null) }));

/**
 * Onboarding regression: an org's runner profile must stay what was set,
 * and "Run now" must answer with either a run id or a clear 4xx error
 * carrying a JSON body — never an empty response.
 *
 * The compose quickstart broke because the seeded demo org's
 * `instance_builtin` profile was reset to `none` by the orchestrator's
 * boot-time trust sweep (its id wasn't in the allowlist), after which
 * runNow refused with a 400 the smoke's `curl -f` swallowed.
 */
import { randomUUID } from 'node:crypto';
import type { ArgumentsHost } from '@nestjs/common';
import { MergecrewError } from '@mergecrew/domain';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { OrgService } from '../src/modules/org/org.service';
import { RunnerProfileService } from '../src/modules/org/runner-profile.service';
import { RunService } from '../src/modules/run/run.service';
import type { CryptoService } from '../src/common/crypto.service';
import type { EventlogService } from '../src/common/eventlog.service';
import type { QueueService } from '../src/common/queue.service';
import type { TelemetryService } from '../src/common/telemetry.service';
import { USER_A, fakePrisma, fakeTenant } from './helpers';

const ENV_KEYS = [
  'MERGECREW_TRUSTED_ORG_IDS',
  'MERGECREW_OWNER_ORG_ID',
  'MERGECREW_SEED_DEMO_PROJECT',
] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.MERGECREW_SEED_DEMO_PROJECT = '0';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

type Row = Record<string, any>;

/** Just enough of a store for org create → profile → runNow. */
function memoryDb() {
  const orgs: Row[] = [];
  const profiles: Row[] = [];
  const projects: Row[] = [];
  const lifecycles: Row[] = [];
  const runs: Row[] = [];
  const tx = {
    organization: {
      findUnique: async ({ where }: any) =>
        orgs.find((o) => (where.id ? o.id === where.id : o.slug === where.slug)) ?? null,
      create: async ({ data }: any) => {
        const row = { id: randomUUID(), deletedAt: null, runsPausedAt: null, runsPauseReason: null, ...data };
        orgs.push(row);
        return row;
      },
    },
    membership: { create: async () => ({}), count: async () => 0 },
    auditLogEntry: { create: async () => ({}) },
    runnerAgent: {
      findMany: async () => [],
      // One self-hosted runner has checked in.
      count: async () => 1,
    },
    // A usable LLM provider, routed by the org's profile.
    llmProvider: {
      findMany: async () => [
        { id: 'prov', kind: 'anthropic', endpoint: null, credentialCiphertext: new Uint8Array([1]), capabilityOverrides: { models: ['m'] } },
      ],
    },
    llmProfile: { findMany: async () => [{ preferenceOrder: ['prov/m'] }] },
    // Nothing spent this month: the org's spend limit isn't reached.
    llmInvocation: { aggregate: async () => ({ _sum: { usdEstimate: 0 } }) },
    runnerProfile: {
      create: async ({ data }: any) => {
        const row = { id: randomUUID(), ...data };
        profiles.push(row);
        return row;
      },
      findUnique: async ({ where }: any) =>
        profiles.find((p) => p.organizationId === where.organizationId) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const row = profiles.find((p) => p.organizationId === where.organizationId);
        if (row) {
          Object.assign(row, update);
          return { ...row };
        }
        const created = { id: randomUUID(), ...create };
        profiles.push(created);
        return created;
      },
    },
    project: {
      findFirst: async ({ where }: any) => {
        const p = projects.find(
          (x) => (where.id ? x.id === where.id : x.slug === where.slug) && x.organizationId === where.organizationId,
        );
        if (!p) return null;
        return {
          ...p,
          demo: false,
          lifecycles: lifecycles.filter((l) => l.projectId === p.id),
          organization: orgs.find((o) => o.id === p.organizationId),
        };
      },
    },
    lifecycle: {
      findFirst: async ({ where }: any) => lifecycles.find((l) => l.projectId === where.projectId) ?? null,
    },
    dailyRun: {
      create: async ({ data }: any) => {
        const row = { id: randomUUID(), ...data };
        runs.push(row);
        return row;
      },
    },
  };
  return { tx, orgs, profiles, projects, lifecycles, runs };
}

function services(db: ReturnType<typeof memoryDb>, organizationId: string) {
  const tenant = fakeTenant({ organizationId, organizationSlug: 'acme', role: 'owner' });
  const prisma = fakePrisma(db.tx);
  const add = jest.fn(async () => ({}));
  return {
    add,
    orgs: new OrgService(prisma, tenant, { emit: jest.fn() } as unknown as TelemetryService),
    profiles: new RunnerProfileService(prisma, tenant, {} as CryptoService),
    runs: new RunService(
      prisma,
      tenant,
      {
        get: () => ({ add }),
        connectionHandle: () => ({
          multi: () => {
            const c = {
              incr: () => c,
              pexpire: () => c,
              exec: async () => [
                [null, 1],
                [null, 1],
              ],
            };
            return c;
          },
        }),
      } as unknown as QueueService,
      {} as EventlogService,
      { emit: jest.fn() } as unknown as TelemetryService,
    ),
  };
}

/** A project that satisfies every runNow precondition except the runner. */
function addRunnableProject(db: ReturnType<typeof memoryDb>, organizationId: string) {
  const id = randomUUID();
  db.projects.push({
    id,
    organizationId,
    slug: 'web',
    runsPausedAt: null,
    runsPauseReason: null,
    connectedRepo: { id: randomUUID() },
    deployTargets: [{ kind: 'dev' }],
  });
  db.lifecycles.push({ id: randomUUID(), projectId: id, version: 1 });
  return id;
}

/** Render an error the way the API does, to assert the HTTP envelope. */
function httpResponseFor(err: unknown): { status: number; body: any } {
  const out: { status: number; body: any } = { status: 0, body: undefined };
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(err, host);
  return out;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to reject');
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('runner profile set during onboarding', () => {
  it('a new org lands in `none`; the profile it picks sticks on re-read', async () => {
    const db = memoryDb();
    const created = await services(db, randomUUID()).orgs.create(USER_A, 'Acme', 'acme');
    const svc = services(db, created.id);

    expect((await svc.profiles.get()).kind).toBe('none');
    await svc.profiles.update({ kind: 'agent' });
    // The original report saw the profile flip back about a second later.
    await tick(1200);
    expect((await svc.profiles.get()).kind).toBe('agent');
  });

  it('an org trusted by id gets instance_builtin at creation and keeps it', async () => {
    const db = memoryDb();
    // Org ids are minted by the DB; trust the one that's about to be created.
    const id = randomUUID();
    process.env.MERGECREW_OWNER_ORG_ID = id;
    const create = db.tx.organization.create;
    db.tx.organization.create = async ({ data }: any) => create({ data: { ...data, id } });

    await services(db, id).orgs.create(USER_A, 'Owner', 'owner');
    await tick(1200);
    const svc = services(db, id);
    expect((await svc.profiles.get()).kind).toBe('instance_builtin');

    addRunnableProject(db, id);
    const result = await svc.runs.runNow('web');
    expect(result).toEqual({ queued: true, projectId: expect.any(String), runId: expect.any(String) });
    expect(db.runs.map((r) => r.id)).toEqual([result.runId]);
    expect(svc.add).toHaveBeenCalledWith(
      'run.due',
      expect.objectContaining({ organizationId: id, runId: result.runId, manual: true }),
      expect.anything(),
    );
  });
});

describe('runNow answers with a run or a clear 4xx, never an empty body', () => {
  it('returns a run id once a supported runner is configured', async () => {
    const db = memoryDb();
    const created = await services(db, randomUUID()).orgs.create(USER_A, 'Acme', 'acme');
    const svc = services(db, created.id);
    addRunnableProject(db, created.id);
    await svc.profiles.update({ kind: 'agent' });

    const result = await svc.runs.runNow('web');
    expect(result.runId).toEqual(expect.any(String));
    expect(result.queued).toBe(true);
  });

  it.each([
    ['no runner profile configured', 'none', /connect your own runner/],
    [
      'a stale instance_builtin row for an untrusted org',
      'instance_builtin',
      /built-in runner isn’t available/,
    ],
  ])('refuses with a 409 JSON error when there is %s', async (_label, kind, message) => {
    const db = memoryDb();
    const created = await services(db, randomUUID()).orgs.create(USER_A, 'Acme', 'acme');
    db.profiles.find((p) => p.organizationId === created.id)!.kind = kind;
    const svc = services(db, created.id);
    addRunnableProject(db, created.id);

    const err = await rejection(svc.runs.runNow('web'));
    expect(err).toBeInstanceOf(MergecrewError);
    const res = httpResponseFor(err);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RUN_NOT_READY');
    expect(res.body.error.message).toMatch(message);
    expect(db.runs).toHaveLength(0);
    expect(svc.add).not.toHaveBeenCalled();
  });

  it('refuses with a 409 JSON error when the project has no repo, and 404 for an unknown project', async () => {
    const db = memoryDb();
    const created = await services(db, randomUUID()).orgs.create(USER_A, 'Acme', 'acme');
    const svc = services(db, created.id);
    await svc.profiles.update({ kind: 'agent' });
    const projectId = addRunnableProject(db, created.id);
    db.projects.find((p) => p.id === projectId)!.connectedRepo = null;

    const noRepo = httpResponseFor(await rejection(svc.runs.runNow('web')));
    expect(noRepo.status).toBe(409);
    expect(noRepo.body.error.message).toMatch(/connect a GitHub repo/);
    expect(noRepo.body.error.details.blockers).toEqual([
      expect.objectContaining({ code: 'repo_not_connected', area: 'repo', scope: 'project' }),
    ]);

    const missing = httpResponseFor(await rejection(svc.runs.runNow('nope')));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toEqual(expect.any(String));
  });
});
