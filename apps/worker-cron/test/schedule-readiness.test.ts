import { describe, expect, it } from 'vitest';
import { scheduleSkipLog, scheduledRunReadiness } from '../src/schedule-readiness.js';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';

/** A tenant transaction over in-memory rows, enough for the readiness loader. */
function fakeWithTenant(rows: {
  runnerKind?: string;
  agents?: number;
  /** When a runner last checked in (returned when none is online). */
  lastSeenAt?: Date;
  llm?: boolean;
  project?: Partial<Record<string, unknown>> | null;
  /** The org's own monthly limit (null = the $100 default) and this month's spend. */
  spendLimitUsd?: number | null;
  monthToDateUsd?: number;
}) {
  const tx = {
    organization: {
      findUnique: async () => ({
        runsPausedAt: null,
        runsPauseReason: null,
        monthlySpendCapUsd: rows.spendLimitUsd ?? null,
        monthlySpendCapDisabledAt: null,
        // A limit the test sets stands for one an admin set.
        monthlySpendCapSetAt: rows.spendLimitUsd == null ? null : new Date('2026-12-01T00:00:00Z'),
      }),
    },
    llmInvocation: { aggregate: async () => ({ _sum: { usdEstimate: rows.monthToDateUsd ?? 0 } }) },
    runnerProfile: { findUnique: async () => (rows.runnerKind ? { kind: rows.runnerKind } : null) },
    runnerAgent: {
      count: async () => rows.agents ?? 0,
      findFirst: async () => (rows.lastSeenAt ? { lastSeenAt: rows.lastSeenAt } : null),
    },
    llmProvider: {
      findMany: async () =>
        rows.llm === false
          ? []
          : [
              {
                id: 'prov',
                kind: 'openai',
                endpoint: null,
                credentialCiphertext: new Uint8Array([1]),
                capabilityOverrides: { models: ['m'] },
              },
            ],
    },
    llmProfile: {
      findMany: async () => (rows.llm === false ? [] : [{ preferenceOrder: ['prov/m'] }]),
    },
    project: {
      findFirst: async () =>
        rows.project === null
          ? null
          : {
              demo: false,
              runsPausedAt: null,
              runsPauseReason: null,
              connectedRepo: { disabledAt: null },
              deployTargets: [{ kind: 'dev' }],
              lifecycles: [{ id: 'l' }],
              ...rows.project,
            },
    },
  };
  return async <T>(_org: string, fn: (t: any) => Promise<T>) => fn(tx);
}

const run = (
  rows: Parameters<typeof fakeWithTenant>[0],
  env: Record<string, string | undefined> = {},
) => scheduledRunReadiness(ORG, PROJECT, { withTenant: fakeWithTenant(rows) as any, env });

describe('scheduledRunReadiness', () => {
  it('skips the slot once the org reached its monthly spend limit, and logs why', async () => {
    const r = await run({ runnerKind: 'agent', agents: 1, monthToDateUsd: 100 });
    expect(r).toMatchObject({ runnable: false, blockers: [expect.objectContaining({ code: 'spend_limit_reached' })] });
    expect(scheduleSkipLog(PROJECT, r).fields).toMatchObject({ blockers: ['spend_limit_reached'] });
    expect(scheduleSkipLog(PROJECT, r).msg).toMatch(/monthly spend limit/);
    // A higher limit the org set lets it run.
    expect(await run({ runnerKind: 'agent', agents: 1, monthToDateUsd: 100, spendLimitUsd: 300 })).toMatchObject({
      runnable: true,
    });
  });

  it('a ready project may start a scheduled run', async () => {
    expect(await run({ runnerKind: 'agent', agents: 1 })).toMatchObject({
      runnable: true,
      status: 'active',
    });
  });

  it('skips when the runner profile is none, or a self-hosted runner never checked in', async () => {
    expect((await run({}))!.blockers.map((b) => b.code)).toEqual(['runner_profile_missing']);
    expect((await run({ runnerKind: 'agent', agents: 0 }))!.blockers.map((b) => b.code)).toEqual([
      'runner_not_checked_in',
    ]);
  });

  it('skips when the self-hosted runner is offline', async () => {
    const r = await run({
      runnerKind: 'agent',
      agents: 0,
      lastSeenAt: new Date('2026-12-15T08:03:00Z'),
    });
    expect(r!.blockers.map((b) => b.code)).toEqual(['runner_offline']);
    expect(scheduleSkipLog(PROJECT, r).msg).toMatch(/runner offline since Dec 15, 08:03 UTC/);
  });

  it('skips when no LLM provider is configured, unless steps run the stub agent', async () => {
    expect(
      (await run({ runnerKind: 'fargate_byo', llm: false }))!.blockers.map((b) => b.code),
    ).toEqual(['llm_provider_missing']);
    expect(
      await run({ runnerKind: 'fargate_byo', llm: false }, { MERGECREW_AGENT_STUB: '1' }),
    ).toMatchObject({
      runnable: true,
    });
  });

  it('skips on missing project setup, as before', async () => {
    const r = await run({
      runnerKind: 'agent',
      agents: 1,
      project: { connectedRepo: null, deployTargets: [], lifecycles: [] },
    });
    expect(r!.blockers.map((b) => b.code)).toEqual([
      'repo_not_connected',
      'dev_target_missing',
      'lifecycle_missing',
    ]);
  });

  it('a paused project never runs', async () => {
    const r = await run({
      runnerKind: 'agent',
      agents: 1,
      project: { runsPausedAt: new Date(), runsPauseReason: 'freeze' },
    });
    expect(r).toMatchObject({ runnable: false, status: 'paused', pausedReason: 'freeze' });
  });

  it('null for a project that no longer exists', async () => {
    expect(await run({ project: null })).toBeNull();
  });
});

describe('scheduleSkipLog', () => {
  it('names the project and every blocker code, never a failed run', async () => {
    const readiness = await run({ llm: false });
    expect(scheduleSkipLog(PROJECT, readiness)).toEqual({
      fields: {
        projectId: PROJECT,
        status: 'setup_incomplete',
        blockers: ['runner_profile_missing', 'llm_provider_missing'],
      },
      msg: 'skipping run.due: project not ready (no runner is connected — connect your own runner from Settings → Runner profile)',
    });
    expect(scheduleSkipLog(PROJECT, null).fields).toEqual({
      projectId: PROJECT,
      blockers: ['project_not_found'],
    });
  });
});
