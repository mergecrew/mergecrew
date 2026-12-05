/**
 * Lifecycle schema validation for conditional agents and budget
 * profiles: unknown agent names and bad globs fail with a clear
 * message at a precise path, like other schema errors.
 */
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { BUILTIN_AGENT_REFS, MergecrewConfig } from '../src/lifecycle.js';
import { STOCK_AGENTS_BY_REF } from '../src/stock-agents.js';
import { DEFAULT_MERGECREW_YAML } from '../src/default-mergecrew-yaml.js';

function issues(raw: unknown): Array<{ path: string; message: string }> {
  const r = MergecrewConfig.safeParse(raw);
  if (r.success) return [];
  return r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

const base = {
  version: 1,
  lifecycle: {
    workflows: [{ id: 'multi-agent', agents: ['planner', 'coder', 'reviewer', 'source-checker'] }],
  },
  agents: {
    'source-checker': { kind: 'Reviewer', runWhen: { changedPaths: ['docs/specs/**', 'data/prices*.csv'] } },
  },
};

describe('conditional agents: schema', () => {
  it('accepts runWhen.changedPaths on an agent', () => {
    expect(issues(base)).toEqual([]);
    const parsed = MergecrewConfig.parse(base);
    expect(parsed.agents['source-checker']!.runWhen).toEqual({
      changedPaths: ['docs/specs/**', 'data/prices*.csv'],
    });
  });

  it('rejects a bad glob at its index', () => {
    const bad = structuredClone(base);
    bad.agents['source-checker'].runWhen.changedPaths = ['docs/specs/**', 'src/{specs/*.ts'];
    expect(issues(bad)).toEqual([
      {
        path: 'agents.source-checker.runWhen.changedPaths.1',
        message: 'invalid glob "src/{specs/*.ts": unbalanced "{}"',
      },
    ]);
  });

  it('rejects an empty changedPaths list and unknown runWhen keys', () => {
    const empty = structuredClone(base) as any;
    empty.agents['source-checker'].runWhen = { changedPaths: [] };
    expect(issues(empty)[0]?.message).toBe('runWhen.changedPaths needs at least one glob');
    const typo = structuredClone(base) as any;
    typo.agents['source-checker'].runWhen = { changedPath: ['x'] };
    expect(issues(typo).map((i) => i.path)).toContain('agents.source-checker.runWhen.changedPaths');
  });

  it('rejects a workflow naming an unknown agent', () => {
    const bad = structuredClone(base);
    bad.lifecycle.workflows[0]!.agents.push('security-reviewr');
    expect(issues(bad)).toEqual([
      {
        path: 'lifecycle.workflows.0.agents.4',
        message:
          'workflow "multi-agent" names unknown agent "security-reviewr"; define it under agents: (defined: source-checker)',
      },
    ]);
  });

  it('built-in agent refs need no definition', () => {
    for (const ref of Object.keys(STOCK_AGENTS_BY_REF)) expect(BUILTIN_AGENT_REFS).toContain(ref);
    const defaults = parseYaml(DEFAULT_MERGECREW_YAML) as { agents: Record<string, unknown> };
    for (const ref of Object.keys(defaults.agents)) expect(BUILTIN_AGENT_REFS).toContain(ref);
    expect(issues(defaults)).toEqual([]);
  });
});

describe('budget profiles: schema', () => {
  const withProfiles = (budgetProfiles: unknown) => ({ ...structuredClone(base), budgetProfiles });

  it('accepts default + research with run cap and agent overrides', () => {
    expect(
      issues(
        withProfiles({
          default: {},
          research: {
            description: 'web research tasks',
            run: { usd: 4 },
            agents: { planner: { usd: 1.5 }, coder: { usd: 3 }, 'source-checker': { budget: { usd: 0.5 } } },
          },
        }),
      ),
    ).toEqual([]);
  });

  it('rejects an override naming an unknown agent', () => {
    expect(issues(withProfiles({ research: { agents: { planer: { usd: 1 } } } }))).toEqual([
      {
        path: 'budgetProfiles.research.agents.planer',
        message: 'budget profile "research" names unknown agent "planer" (defined: source-checker)',
      },
    ]);
  });

  it('rejects names that cannot be an intent tag', () => {
    expect(issues(withProfiles({ 'Deep Research': {} }))[0]?.message).toContain(
      'must be lowercase letters, digits, "-" or "_"',
    );
  });

  it('rejects mixing shorthand and explicit overrides, and empty overrides', () => {
    expect(issues(withProfiles({ r: { agents: { coder: { usd: 1, budget: { usd: 2 } } } } }))[0]?.message).toBe(
      'use either { usd, tokens } or { budget, runBudget }, not both',
    );
    expect(issues(withProfiles({ r: { agents: { coder: {} } } }))[0]?.message).toBe(
      'an agent override needs usd, tokens, budget or runBudget',
    );
  });

  it('rejects unknown keys and non-positive caps', () => {
    expect(issues(withProfiles({ r: { runCap: { usd: 4 } } })).length).toBeGreaterThan(0);
    expect(issues(withProfiles({ r: { run: { usd: 0 } } })).map((i) => i.path)).toEqual(['budgetProfiles.r.run.usd']);
  });

  it('accepts a workflow the lifecycle defines', () => {
    const cfg = withProfiles({ quick: { description: 'small tasks', workflow: 'quick' } });
    cfg.lifecycle.workflows.push({ id: 'quick', agents: ['coder', 'reviewer'] });
    expect(issues(cfg)).toEqual([]);
  });

  it('rejects a workflow the lifecycle does not define', () => {
    expect(issues(withProfiles({ quick: { workflow: 'quik' } }))).toEqual([
      {
        path: 'budgetProfiles.quick.workflow',
        message: 'budget profile "quick" names unknown workflow "quik" (workflows: multi-agent)',
      },
    ]);
    expect(new Set(issues(withProfiles({ quick: { workflow: '' } })).map((i) => i.path))).toEqual(
      new Set(['budgetProfiles.quick.workflow']),
    );
  });
});

describe('custom skills: names', () => {
  const skill = { description: 'x', inputSchema: {}, endpoint: 'https://example.com/hook' };

  it.each(['repo.read_file', 'repo.git.open_pr', 'deploy.dev', 'slack.post', 'web.search'])(
    'rejects a custom skill named after the built-in "%s"',
    (name) => {
      expect(issues({ ...base, skills: { [name]: skill } })).toEqual([
        { path: `skills.${name}`, message: expect.stringContaining("can't replace built-in ones") },
      ]);
    },
  );

  it.each(['repo.custom_lookup', 'build.fast', 'deploy.staging', 'tracker.sync', 'web.crawl'])(
    'rejects the reserved prefix in "%s"',
    (name) => {
      expect(issues({ ...base, skills: { [name]: skill } })).toEqual([
        { path: `skills.${name}`, message: expect.stringContaining('reserved prefix') },
      ]);
    },
  );

  it('accepts other names', () => {
    expect(
      issues({
        ...base,
        skills: { 'custom.repo.read_file': skill, 'acme.lookup': skill, notify: skill },
      }),
    ).toEqual([]);
  });
});
