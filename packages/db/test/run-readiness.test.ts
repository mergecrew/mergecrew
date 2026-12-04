import { describe, expect, it } from 'vitest';
import type { Tx } from '../src/client.js';
import { loadRunReadinessFacts, loadRunReadinessOrgFacts } from '../src/run-readiness.js';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';

/** A transaction stand-in that records calls and fails if two overlap. */
function fakeTx(rows: {
  org?: Record<string, unknown> | null;
  project?: Record<string, unknown> | null;
  profileKind?: string | null;
  agents?: number;
  providers?: Array<Record<string, unknown>>;
  profiles?: Array<Record<string, unknown>>;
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
    runnerAgent: { count: op('runnerAgent.count', () => rows.agents ?? 0) },
    llmProvider: { findMany: op('llmProvider.findMany', () => rows.providers ?? []) },
    llmProfile: { findMany: op('llmProfile.findMany', () => rows.profiles ?? []) },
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
    expect(await loadRunReadinessOrgFacts(tx, ORG)).toEqual({
      org: { runsPausedAt: pausedAt, runsPauseReason: 'incident' },
      runner: { kind: 'agent', checkedInAgents: 2 },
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
    // Only runners that are live and have checked in count.
    const count = calls.find(([n]) => n === 'runnerAgent.count')![1];
    expect(count.where).toEqual({
      organizationId: ORG,
      revokedAt: null,
      lastSeenAt: { not: null },
    });
  });

  it('defaults to runner kind none, and returns null for an unknown org', async () => {
    expect((await loadRunReadinessOrgFacts(fakeTx({}).tx, ORG))!.runner).toEqual({
      kind: 'none',
      checkedInAgents: 0,
    });
    expect(await loadRunReadinessOrgFacts(fakeTx({ org: null }).tx, ORG)).toBeNull();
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
