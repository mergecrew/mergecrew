jest.mock('@mergecrew/db', () => ({
  seedDemoProject: jest.fn(),
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn(),
  ...jest.requireActual('@mergecrew/db/run-readiness'),
  DEFAULT_MONTHLY_SPEND_LIMIT_USD: 100,
  orgSpendLimitStatus: jest.fn(async () => ({ reached: false })),
  spendLimitReachedMessage: jest.fn(),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({ getGitHubAppCredentials: jest.fn(() => null) }));

/**
 * Limits a tenant can't lift:
 *   - orgs per user (owned) and org creations per hour;
 *   - the org concurrency cap has a ceiling for untrusted orgs, and 0
 *     means that ceiling rather than unlimited;
 *   - Run now is rate limited per org and per user.
 */
import { MergecrewError } from '@mergecrew/domain';
import { hitFixedWindow } from '../src/common/rate-limit';
import { OrgService } from '../src/modules/org/org.service';
import { RunService } from '../src/modules/run/run.service';
import type { TelemetryService } from '../src/common/telemetry.service';
import { ORG_A, USER_A, fakePrisma, fakeTenant } from './helpers';

const ENV = [
  'MAX_ORGS_PER_USER',
  'ORG_CREATE_PER_HOUR',
  'ORG_CONCURRENCY_CAP_MAX',
  'MERGECREW_TRUSTED_ORG_IDS',
  'MERGECREW_OWNER_ORG_ID',
  'RUN_NOW_PER_ORG_PER_MIN',
  'RUN_NOW_PER_USER_PER_MIN',
  'MERGECREW_SEED_DEMO_PROJECT',
];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.MERGECREW_SEED_DEMO_PROJECT = '0';
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function orgCreateSetup(owned: number, ownedLastHour: number) {
  const tx = {
    organization: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => ({ id: ORG_A, ...data })),
    },
    membership: {
      create: jest.fn(async () => ({})),
      count: jest.fn(async ({ where }: any) => (where.createdAt ? ownedLastHour : owned)),
    },
    runnerProfile: { create: jest.fn(async () => ({})) },
  };
  const svc = new OrgService(fakePrisma(tx), fakeTenant(), {
    emit: jest.fn(),
  } as unknown as TelemetryService);
  return { svc, tx };
}

async function errorOf(p: Promise<unknown>): Promise<MergecrewError | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return err as MergecrewError;
  }
}

describe('org creation limits', () => {
  it('allows a user under both limits', async () => {
    const { svc, tx } = orgCreateSetup(1, 0);
    await svc.create(USER_A, 'Acme', 'acme');
    expect(tx.organization.create).toHaveBeenCalled();
  });

  it('refuses once the user owns the maximum number of orgs', async () => {
    const { svc, tx } = orgCreateSetup(5, 0);
    const err = await errorOf(svc.create(USER_A, 'Acme', 'acme'));
    expect(err?.code).toBe('ORG_LIMIT_REACHED');
    expect(err?.httpStatus).toBe(403);
    expect(tx.organization.create).not.toHaveBeenCalled();
    // Only owned orgs count.
    expect(tx.membership.count.mock.calls[0]![0].where).toMatchObject({
      userId: USER_A,
      role: 'owner',
    });
  });

  it('rate limits creations per hour', async () => {
    process.env.ORG_CREATE_PER_HOUR = '2';
    const { svc, tx } = orgCreateSetup(2, 2);
    const err = await errorOf(svc.create(USER_A, 'Acme', 'acme'));
    expect(err?.code).toBe('RATE_LIMITED');
    expect(err?.httpStatus).toBe(429);
    expect(tx.organization.create).not.toHaveBeenCalled();
  });

  it('MAX_ORGS_PER_USER raises the cap', async () => {
    process.env.MAX_ORGS_PER_USER = '10';
    const { svc } = orgCreateSetup(5, 0);
    await expect(svc.create(USER_A, 'Acme', 'acme')).resolves.toMatchObject({ slug: 'acme' });
  });
});

describe('org concurrency cap ceiling', () => {
  function capSetup(stored: number) {
    const row = { orgConcurrencyCap: stored };
    const tx = {
      organization: {
        findUnique: jest.fn(async () => row),
        update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
      },
    };
    return new OrgService(fakePrisma(tx), fakeTenant(), {
      emit: jest.fn(),
    } as unknown as TelemetryService);
  }

  it('an untrusted org cannot set more than the ceiling', async () => {
    const err = await errorOf(capSetup(2).updateConcurrencyCap(50));
    expect(err?.code).toBe('VALIDATION_FAILED');
  });

  it('for an untrusted org 0 means the ceiling, not unlimited', async () => {
    const svc = capSetup(2);
    await svc.updateConcurrencyCap(0);
    await expect(svc.getConcurrencyCap()).resolves.toEqual({
      orgConcurrencyCap: 0,
      effectiveCap: 4,
      maxCap: 4,
    });
  });

  it('a trusted org keeps unlimited and has no ceiling', async () => {
    process.env.MERGECREW_TRUSTED_ORG_IDS = ORG_A;
    const svc = capSetup(0);
    await svc.updateConcurrencyCap(50);
    await expect(svc.getConcurrencyCap()).resolves.toEqual({
      orgConcurrencyCap: 50,
      effectiveCap: 50,
      maxCap: null,
    });
  });
});

describe('Run now rate limit', () => {
  function counterRedis() {
    const counts = new Map<string, number>();
    return {
      counts,
      multi: () => {
        let key = '';
        const chain = {
          incr: (k: string) => {
            key = k;
            return chain;
          },
          pexpire: () => chain,
          exec: async () => {
            counts.set(key, (counts.get(key) ?? 0) + 1);
            return [
              [null, counts.get(key)],
              [null, 1],
            ];
          },
        };
        return chain;
      },
    };
  }

  it('hitFixedWindow allows up to the limit per window', async () => {
    const redis = counterRedis();
    const now = 1_800_000_000_000;
    const results = [];
    for (let i = 0; i < 4; i++)
      results.push((await hitFixedWindow(redis as any, 'k', 3, 60, now)).allowed);
    expect(results).toEqual([true, true, true, false]);
    // The next window starts fresh.
    expect((await hitFixedWindow(redis as any, 'k', 3, 60, now + 60_000)).allowed).toBe(true);
  });

  it('runNow answers 429 past the per-org limit, before touching the project', async () => {
    process.env.RUN_NOW_PER_ORG_PER_MIN = '2';
    const redis = counterRedis();
    const findFirst = jest.fn(async () => null);
    const prisma = fakePrisma({ project: { findFirst } });
    const svc = new RunService(
      prisma,
      fakeTenant(),
      { connectionHandle: () => redis, get: () => ({ add: jest.fn() }) } as any,
      {} as any,
      {} as any,
    );
    // The first two get past the limiter (and fail later on the missing project).
    for (let i = 0; i < 2; i++) {
      const err = await errorOf(svc.runNow('widgets', {}));
      expect(err?.code).not.toBe('RATE_LIMITED');
    }
    const calls = findFirst.mock.calls.length;
    const err = await errorOf(svc.runNow('widgets', {}));
    expect(err?.code).toBe('RATE_LIMITED');
    expect(err?.httpStatus).toBe(429);
    expect(findFirst.mock.calls.length).toBe(calls);
  });

  it('also limits one user across orgs', async () => {
    process.env.RUN_NOW_PER_USER_PER_MIN = '1';
    const redis = counterRedis();
    const prisma = fakePrisma({ project: { findFirst: jest.fn(async () => null) } });
    const queue = { connectionHandle: () => redis, get: () => ({ add: jest.fn() }) } as any;
    const inA = new RunService(prisma, fakeTenant(), queue, {} as any, {} as any);
    const inB = new RunService(
      prisma,
      fakeTenant({ organizationId: '33333333-3333-4333-8333-333333333333' }),
      queue,
      {} as any,
      {} as any,
    );
    expect((await errorOf(inA.runNow('w', {})))?.code).not.toBe('RATE_LIMITED');
    expect((await errorOf(inB.runNow('w', {})))?.code).toBe('RATE_LIMITED');
  });
});
