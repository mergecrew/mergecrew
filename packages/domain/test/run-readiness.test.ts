import { describe, expect, it } from 'vitest';
import {
  agentStubEnabled,
  demoProjectReadOnly,
  evaluateRunReadiness,
  evaluateStoredRunReadiness,
  firstRunBlockerMessage,
  llmRoutable,
  RUN_BLOCKER_CODES,
  type RunReadinessFacts,
} from '../src/run-readiness.js';

const PROVIDER = {
  id: 'prov-1',
  kind: 'anthropic',
  hasCredential: true,
  endpoint: null,
  models: ['m-large', 'm-small'],
};

/** Facts for a project that can run. */
function ready(): RunReadinessFacts {
  return {
    org: { runsPausedAt: null, runsPauseReason: null },
    runner: { kind: 'agent', trustedForBuiltin: false, checkedInAgents: 1 },
    llm: {
      required: true,
      providers: [PROVIDER],
      profiles: [{ preferenceOrder: ['prov-1/m-large'] }],
    },
    project: {
      demoReadOnly: false,
      runsPausedAt: null,
      runsPauseReason: null,
      repoConnected: true,
      hasDevTarget: true,
      hasLifecycle: true,
    },
  };
}

const codes = (f: RunReadinessFacts) => evaluateRunReadiness(f).blockers.map((b) => b.code);

describe('RUN_BLOCKER_CODES', () => {
  it('lists the codes in the order evaluateRunReadiness reports them', () => {
    // Every blocker at once, picking each alternative of the mutually
    // exclusive runner / LLM / repo checks in turn.
    const runners: RunReadinessFacts['runner'][] = [
      { kind: 'none', trustedForBuiltin: false, checkedInAgents: 0 },
      { kind: 'instance_builtin', trustedForBuiltin: false, checkedInAgents: 0 },
      { kind: 'mystery', trustedForBuiltin: false, checkedInAgents: 0 },
      { kind: 'agent', trustedForBuiltin: false, checkedInAgents: 0 },
      {
        kind: 'agent',
        trustedForBuiltin: false,
        checkedInAgents: 0,
        lastCheckInAt: '2026-12-15T08:03:00Z',
      },
    ];
    const llms: RunReadinessFacts['llm'][] = [
      { required: true, providers: [], profiles: [] },
      { required: true, providers: [{ ...PROVIDER, hasCredential: false }], profiles: [] },
      { required: true, providers: [PROVIDER], profiles: [{ preferenceOrder: ['other/x'] }] },
    ];
    const seen = new Set<string>();
    for (const runner of runners) {
      for (const llm of llms) {
        for (const repoConnected of [false, true]) {
          const f = ready();
          f.org = { runsPausedAt: new Date(), runsPauseReason: null };
          f.runner = runner;
          f.llm = llm;
          f.spendLimit = { reached: true };
          f.project = {
            demoReadOnly: true,
            runsPausedAt: new Date(),
            runsPauseReason: null,
            repoConnected,
            repoDisabled: true,
            hasDevTarget: false,
            hasLifecycle: false,
          };
          const got = codes(f);
          got.forEach((c) => seen.add(c));
          const order = got.map((c) => RUN_BLOCKER_CODES.indexOf(c));
          expect(order, got.join(', ')).toEqual([...order].sort((a, b) => a - b));
        }
      }
    }
    expect([...seen].sort()).toEqual([...RUN_BLOCKER_CODES].sort());
  });
});

describe('evaluateRunReadiness', () => {
  it('a fully set-up project is active and runnable', () => {
    expect(evaluateRunReadiness(ready())).toEqual({
      runnable: true,
      status: 'active',
      paused: false,
      pausedScope: null,
      pausedReason: null,
      blockers: [],
    });
  });

  it('an org pause wins over a project pause and comes first', () => {
    const f = ready();
    f.org = { runsPausedAt: new Date(), runsPauseReason: 'incident' };
    f.project!.runsPausedAt = new Date();
    f.project!.runsPauseReason = 'tuning prompts';
    f.project!.repoConnected = false;
    const r = evaluateRunReadiness(f);
    expect(r).toMatchObject({
      runnable: false,
      status: 'paused',
      paused: true,
      pausedScope: 'org',
      pausedReason: 'incident',
    });
    expect(r.blockers.map((b) => b.code)).toEqual([
      'runs_paused_org',
      'runs_paused_project',
      'repo_not_connected',
    ]);
    expect(firstRunBlockerMessage(r)).toBe('runs paused org-wide: incident');
  });

  it('a project pause keeps its reason and is never runnable', () => {
    const f = ready();
    f.project!.runsPausedAt = '2026-01-01T00:00:00Z';
    f.project!.runsPauseReason = 'tuning prompts';
    const r = evaluateRunReadiness(f);
    expect(r).toMatchObject({
      runnable: false,
      status: 'paused',
      pausedScope: 'project',
      pausedReason: 'tuning prompts',
    });
    expect(firstRunBlockerMessage(r)).toBe('runs paused for this project: tuning prompts');
  });

  it('missing setup is "setup incomplete", not paused', () => {
    const f = ready();
    f.project!.repoConnected = false;
    f.project!.hasDevTarget = false;
    f.project!.hasLifecycle = false;
    const r = evaluateRunReadiness(f);
    expect(r).toMatchObject({
      runnable: false,
      status: 'setup_incomplete',
      paused: false,
      pausedScope: null,
    });
    expect(r.blockers.map((b) => [b.code, b.area, b.scope])).toEqual([
      ['repo_not_connected', 'repo', 'project'],
      ['dev_target_missing', 'dev_target', 'project'],
      ['lifecycle_missing', 'lifecycle', 'project'],
    ]);
  });

  it('a disabled repo blocks runs', () => {
    const f = ready();
    f.project!.repoDisabled = true;
    expect(codes(f)).toEqual(['repo_disabled']);
  });

  it.each([
    ['none', false, 0, 'runner_profile_missing'],
    ['instance_builtin', false, 0, 'runner_not_trusted'],
    ['something_new', false, 0, 'runner_profile_unsupported'],
    ['agent', false, 0, 'runner_not_checked_in'],
  ])('runner %s (trusted=%s, %s checked in) → %s', (kind, trusted, agents, code) => {
    const f = ready();
    f.runner = { kind, trustedForBuiltin: trusted, checkedInAgents: agents };
    expect(codes(f)).toEqual([code]);
    expect(evaluateRunReadiness(f).status).toBe('setup_incomplete');
  });

  it('says since when a runner that checked in before is offline', () => {
    const f = ready();
    f.runner = {
      kind: 'agent',
      trustedForBuiltin: false,
      checkedInAgents: 0,
      lastCheckInAt: new Date('2026-12-15T08:03:00Z'),
    };
    const r = evaluateRunReadiness(f);
    expect(r.blockers).toEqual([
      expect.objectContaining({
        code: 'runner_offline',
        area: 'runner',
        message: expect.stringMatching(/^runner offline since Dec 15, 08:03 UTC — /),
      }),
    ]);
    expect(r.status).toBe('setup_incomplete');
    // An ISO string works the same; an unreadable one counts as never seen.
    f.runner.lastCheckInAt = '2026-12-15T08:03:00.000Z';
    expect(codes(f)).toEqual(['runner_offline']);
    f.runner.lastCheckInAt = 'not a date';
    expect(codes(f)).toEqual(['runner_not_checked_in']);
    // A runner online now wins over an older check-in.
    f.runner.checkedInAgents = 1;
    expect(codes(f)).toEqual([]);
  });

  it.each([
    ['instance_builtin', true, 0],
    ['fargate_byo', false, 0],
    ['github_actions', false, 0],
    ['agent', false, 2],
  ])('runner %s (trusted=%s, %s checked in) can run', (kind, trusted, agents) => {
    const f = ready();
    f.runner = { kind, trustedForBuiltin: trusted, checkedInAgents: agents };
    expect(codes(f)).toEqual([]);
  });

  it('no LLM provider, an unusable one, or none routed by a profile each block', () => {
    const none = ready();
    none.llm.providers = [];
    expect(codes(none)).toEqual(['llm_provider_missing']);

    const noKey = ready();
    noKey.llm.providers = [{ ...PROVIDER, hasCredential: false }];
    expect(codes(noKey)).toEqual(['llm_provider_unusable']);

    const unrouted = ready();
    unrouted.llm.profiles = [];
    expect(codes(unrouted)).toEqual(['llm_no_routable_model']);
  });

  it('skips the LLM checks when steps run the stub agent', () => {
    const f = ready();
    f.llm = { required: false, providers: [], profiles: [] };
    expect(codes(f)).toEqual([]);
  });

  it('reports a reached spend limit', () => {
    const f = ready();
    f.spendLimit = { reached: true };
    expect(evaluateRunReadiness(f).blockers).toEqual([
      {
        code: 'spend_limit_reached',
        area: 'spend',
        scope: 'org',
        message: 'the org reached its monthly spend limit',
      },
    ]);
    f.spendLimit = { reached: false };
    expect(codes(f)).toEqual([]);
  });

  it('a read-only demo project is "demo", whatever else is missing', () => {
    const f = ready();
    f.project!.demoReadOnly = true;
    f.project!.repoConnected = false;
    const r = evaluateRunReadiness(f);
    expect(r.status).toBe('demo');
    expect(r.runnable).toBe(false);
    expect(r.blockers[0]!.code).toBe('demo_project');
  });

  it('without project facts, checks the org only', () => {
    const f = ready();
    delete f.project;
    expect(evaluateRunReadiness(f).status).toBe('active');
    f.runner.kind = 'none';
    expect(evaluateRunReadiness(f)).toMatchObject({ status: 'setup_incomplete', runnable: false });
  });
});

describe('llmRoutable', () => {
  it('needs a profile ref to a declared model of a usable provider', () => {
    expect(llmRoutable([PROVIDER], [{ preferenceOrder: ['prov-1/m-small'] }])).toBe(true);
    expect(llmRoutable([PROVIDER], [{ preferenceOrder: ['prov-1/unknown'] }])).toBe(false);
    expect(llmRoutable([PROVIDER], [{ preferenceOrder: ['other/m-small'] }])).toBe(false);
    expect(llmRoutable([PROVIDER], [{ preferenceOrder: 'not-a-list' }])).toBe(false);
    expect(
      llmRoutable(
        [{ ...PROVIDER, hasCredential: false }],
        [{ preferenceOrder: ['prov-1/m-small'] }],
      ),
    ).toBe(false);
  });

  it('an Ollama provider needs an endpoint, not a key', () => {
    const ollama = {
      id: 'o',
      kind: 'ollama',
      hasCredential: false,
      endpoint: 'http://ollama:11434',
      models: ['qwen'],
    };
    expect(llmRoutable([ollama], [{ preferenceOrder: ['o/qwen'] }])).toBe(true);
    expect(llmRoutable([{ ...ollama, endpoint: null }], [{ preferenceOrder: ['o/qwen'] }])).toBe(
      false,
    );
  });
});

describe('environment switches', () => {
  it('agentStubEnabled follows the stub and demo-mode flags', () => {
    expect(agentStubEnabled({})).toBe(false);
    expect(agentStubEnabled({ MERGECREW_AGENT_STUB: '1' })).toBe(true);
    expect(agentStubEnabled({ MERGECREW_DEMO_MODE: '1' })).toBe(true);
    expect(agentStubEnabled({ MERGECREW_DEMO_MODE: '0' })).toBe(false);
  });

  it('demo projects are read-only outside demo mode', () => {
    expect(demoProjectReadOnly(true, {})).toBe(true);
    expect(demoProjectReadOnly(true, { MERGECREW_DEMO_MODE: '1' })).toBe(false);
    expect(demoProjectReadOnly(false, {})).toBe(false);
  });
});

describe('evaluateStoredRunReadiness', () => {
  const ORG = '00000000-0000-4000-8000-0000000000a1';
  const stored = () => ({
    org: { runsPausedAt: null, runsPauseReason: null },
    runner: { kind: 'instance_builtin', checkedInAgents: 0 },
    llm: { providers: [], profiles: [] },
    project: {
      demo: true,
      runsPausedAt: null,
      runsPauseReason: null,
      repoConnected: true,
      repoDisabled: false,
      hasDevTarget: true,
      hasLifecycle: true,
    },
  });

  it('applies trust, the stub agent and demo mode from the environment', () => {
    const plain = evaluateStoredRunReadiness(ORG, stored(), {});
    expect(plain.status).toBe('demo');
    expect(plain.blockers.map((b) => b.code)).toEqual([
      'demo_project',
      'runner_not_trusted',
      'llm_provider_missing',
    ]);

    const demoMode = evaluateStoredRunReadiness(ORG, stored(), {
      MERGECREW_DEMO_MODE: '1',
      MERGECREW_OWNER_ORG_ID: ORG,
    });
    expect(demoMode).toMatchObject({ runnable: true, status: 'active' });
  });

  it('without a project, checks the org only', () => {
    const { project: _project, ...org } = stored();
    expect(
      evaluateStoredRunReadiness(ORG, org, {
        MERGECREW_AGENT_STUB: '1',
        MERGECREW_TRUSTED_ORG_IDS: ORG,
      }).status,
    ).toBe('active');
  });
});
