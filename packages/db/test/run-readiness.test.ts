import { describe, expect, it } from 'vitest';
import type { Tx } from '../src/client.js';
import {
  RUNNER_ONLINE_WINDOW_MS,
  loadRunReadinessFacts,
  loadRunReadinessOrgFacts,
} from '../src/run-readiness.js';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';

/** A transaction stand-in that records calls and fails if two overlap. */
function fakeTx(rows: {
  org?: Record<string, unknown> | null;
  project?: Record<string, unknown> | null;
  profileKind?: string | null;
  agents?: number;
  /** The latest `lastSeenAt` of any runner (returned when none is online). */
  lastSeenAt?: Date | null;
  providers?: Array<Record<string, unknown>>;
  profiles?: Array<Record<string, unknown>>;
  /** Sum of `llm_invocations.usd_estimate` this month. */
  monthToDateUsd?: number;
}) {
  const calls: Array<[string, any]> = [];
  let inFlight = 0;
  const op =
    <T>(name: string, value: (args: any) => T) =>
    async (args: any) => {
      if (inFlight > 0) throw new Error(`${name} ran while another query was in flight`);
      inFlight++;
      calls.push([name, args]);
      await Promise.resolve();
      inFlight--;
      return value(args);
    };
  const tx = {
    organization: {
      findUnique: op('organization.findUnique', () =>
        rows.org === undefined ? { runsPausedAt: null, runsPauseReason: null } : rows.org,
      ),
    },
    runnerProfile: {
      findUnique: op('runnerProfile.findUnique', () =>
        rows.profileKind ? { kind: rows.profileKind } : null,
      ),
    },
    runnerAgent: {
      count: op('runnerAgent.count', () => rows.agents ?? 0),
      findFirst: op('runnerAgent.findFirst', () =>
        rows.lastSeenAt ? { lastSeenAt: rows.lastSeenAt } : null,
      ),
    },
    llmProvider: { findMany: op('llmProvider.findMany', () => rows.providers ?? []) },
    llmProfile: { findMany: op('llmProfile.findMany', () => rows.profiles ?? []) },
    llmInvocation: {
      aggregate: op('llmInvocation.aggregate', () => ({ _sum: { usdEstimate: rows.monthToDateUsd ?? 0 } })),
    },
    project: {
      findFirst: op('project.findFirst', () => (rows.project === undefined ? null : rows.project)),
    },
  };
  return { tx: tx as unknown as Tx, calls };
}

describe('loadRunReadinessOrgFacts', () => {
  it('maps the runner profile, checked-in runners, and LLM providers and profiles', async () => {
    const pausedAt = new Date('2026-01-01T00:00:00Z');
    const { tx, calls } = fakeTx({
      org: { runsPausedAt: pausedAt, runsPauseReason: 'incident' },
      profileKind: 'agent',
      agents: 2,
      providers: [
        {
          id: 'p1',
          kind: 'anthropic',
          endpoint: null,
          credentialCiphertext: new Uint8Array([1]),
          capabilityOverrides: { models: ['m1', 7, 'm2'] },
        },
        {
          id: 'p2',
          kind: 'ollama',
          endpoint: 'http://ollama:11434',
          credentialCiphertext: null,
          capabilityOverrides: null,
        },
      ],
      profiles: [{ preferenceOrder: ['p1/m1'] }],
    });
    const now = new Date('2026-12-16T12:00:00Z');
    expect(await loadRunReadinessOrgFacts(tx, ORG, now)).toEqual({
      org: { runsPausedAt: pausedAt, runsPauseReason: 'incident' },
      spendLimit: { reached: false },
      runner: { kind: 'agent', checkedInAgents: 2, lastCheckInAt: null },
      llm: {
        providers: [
          {
            id: 'p1',
            kind: 'anthropic',
            hasCredential: true,
            endpoint: null,
            models: ['m1', 'm2'],
          },
          {
            id: 'p2',
            kind: 'ollama',
            hasCredential: false,
            endpoint: 'http://ollama:11434',
            models: [],
          },
        ],
        profiles: [{ preferenceOrder: ['p1/m1'] }],
      },
    });
    // Only enrolled runners that aren't revoked and checked in within the
    // last 15 minutes count.
    const count = calls.find(([n]) => n === 'runnerAgent.count')![1];
    expect(count.where).toEqual({
      organizationId: ORG,
      revokedAt: null,
      boundStepId: null,
      lastSeenAt: { gte: new Date('2026-12-16T11:45:00Z') },
    });
    expect(RUNNER_ONLINE_WINDOW_MS).toBe(15 * 60_000);
    // Runners are online: no need to look up the last check-in.
    expect(calls.some(([n]) => n === 'runnerAgent.findFirst')).toBe(false);
  });

  it('reports when a runner last checked in when none is online', async () => {
    const seen = new Date('2026-12-15T08:03:00Z');
    const { tx, calls } = fakeTx({ profileKind: 'agent', agents: 0, lastSeenAt: seen });
    expect((await loadRunReadinessOrgFacts(tx, ORG))!.runner).toEqual({
      kind: 'agent',
      checkedInAgents: 0,
      lastCheckInAt: seen,
    });
    const last = calls.find(([n]) => n === 'runnerAgent.findFirst')![1];
    expect(last).toEqual({
      where: { organizationId: ORG, revokedAt: null, boundStepId: null, lastSeenAt: { not: null } },
      orderBy: { lastSeenAt: 'desc' },
      select: { lastSeenAt: true },
    });
  });

  it('defaults to runner kind none, and returns null for an unknown org', async () => {
    expect((await loadRunReadinessOrgFacts(fakeTx({}).tx, ORG))!.runner).toEqual({
      kind: 'none',
      checkedInAgents: 0,
      lastCheckInAt: null,
    });
    expect(await loadRunReadinessOrgFacts(fakeTx({ org: null }).tx, ORG)).toBeNull();
  });
});

describe('loadRunReadinessOrgFacts: monthly spend limit (#888)', () => {
  const NOW = new Date('2026-12-15T12:00:00Z');
  const org = (cap: number | null, disabledAt: Date | null = null) => ({
    runsPausedAt: null,
    runsPauseReason: null,
    monthlySpendCapUsd: cap,
    monthlySpendCapDisabledAt: disabledAt,
    // A non-null cap here stands for one an admin set.
    monthlySpendCapSetAt: cap === null ? null : new Date('2026-12-02T00:00:00Z'),
  });

  it('is reached at the $100 default, with the product message', async () => {
    const { tx, calls } = fakeTx({ org: org(null), monthToDateUsd: 100 });
    const facts = await loadRunReadinessOrgFacts(tx, ORG, NOW);
    expect(facts!.spendLimit).toEqual({
      reached: true,
      message: expect.stringMatching(
        /^This organization reached its monthly spend limit \(\$100\.00 spent of \$100\.00 this month\)\. New runs won't start until the limit resets on Jan 1 \(UTC\)/,
      ),
    });
    // Month-to-date: this org, from 00:00 UTC on the 1st.
    const agg = calls.find(([n]) => n === 'llmInvocation.aggregate')![1];
    expect(agg.where).toEqual({ organizationId: ORG, occurredAt: { gte: new Date('2026-12-01T00:00:00Z') } });
    // The org's limit is read with the pause, in one query.
    const find = calls.find(([n]) => n === 'organization.findUnique')![1];
    expect(find.select).toMatchObject({
      monthlySpendCapUsd: true,
      monthlySpendCapDisabledAt: true,
      monthlySpendCapSetAt: true,
    });
  });

  it('is not reached under the limit, or under a higher limit the org set', async () => {
    expect((await loadRunReadinessOrgFacts(fakeTx({ org: org(null), monthToDateUsd: 99.99 }).tx, ORG, NOW))!.spendLimit)
      .toEqual({ reached: false });
    expect((await loadRunReadinessOrgFacts(fakeTx({ org: org(300), monthToDateUsd: 150 }).tx, ORG, NOW))!.spendLimit)
      .toEqual({ reached: false });
    expect((await loadRunReadinessOrgFacts(fakeTx({ org: org(300), monthToDateUsd: 300 }).tx, ORG, NOW))!.spendLimit)
      .toMatchObject({ reached: true, message: expect.stringContaining('$300.00 spent of $300.00') });
  });

  it('is never reached when the org turned the limit off, and skips the spend sum', async () => {
    const { tx, calls } = fakeTx({ org: org(50, new Date('2026-12-01T00:00:00Z')), monthToDateUsd: 1000 });
    expect((await loadRunReadinessOrgFacts(tx, ORG, NOW))!.spendLimit).toEqual({ reached: false });
    expect(calls.some(([n]) => n === 'llmInvocation.aggregate')).toBe(false);
  });

  it('carries into the project facts', async () => {
    const { tx } = fakeTx({
      org: org(10),
      monthToDateUsd: 12,
      project: {
        demo: false,
        runsPausedAt: null,
        runsPauseReason: null,
        connectedRepo: { disabledAt: null },
        deployTargets: [{ kind: 'dev' }],
        lifecycles: [{ id: 'l' }],
      },
    });
    expect((await loadRunReadinessFacts(tx, ORG, PROJECT, NOW))!.spendLimit).toMatchObject({ reached: true });
  });
});

describe('loadRunReadinessFacts', () => {
  it('adds the project: demo, pause, repo, dev target, lifecycle', async () => {
    const { tx, calls } = fakeTx({
      profileKind: 'instance_builtin',
      project: {
        demo: false,
        runsPausedAt: null,
        runsPauseReason: null,
        connectedRepo: { disabledAt: new Date() },
        deployTargets: [{ kind: 'dev' }],
        lifecycles: [],
      },
    });
    const facts = await loadRunReadinessFacts(tx, ORG, PROJECT);
    expect(facts!.project).toEqual({
      demo: false,
      runsPausedAt: null,
      runsPauseReason: null,
      repoConnected: true,
      repoDisabled: true,
      hasDevTarget: true,
      hasLifecycle: false,
    });
    const find = calls.find(([n]) => n === 'project.findFirst')![1];
    expect(find.where).toEqual({ id: PROJECT, organizationId: ORG, deletedAt: null });
    expect(find.select.deployTargets).toEqual({ where: { kind: 'dev' }, select: { kind: true } });
  });

  it('no repo, no dev target', async () => {
    const { tx } = fakeTx({
      project: {
        demo: true,
        runsPausedAt: null,
        runsPauseReason: null,
        connectedRepo: null,
        deployTargets: [],
        lifecycles: [{ id: 'l' }],
      },
    });
    expect((await loadRunReadinessFacts(tx, ORG, PROJECT))!.project).toMatchObject({
      demo: true,
      repoConnected: false,
      repoDisabled: false,
      hasDevTarget: false,
      hasLifecycle: true,
    });
  });

  it('returns null for a missing project', async () => {
    expect(await loadRunReadinessFacts(fakeTx({ project: null }).tx, ORG, PROJECT)).toBeNull();
  });
});
