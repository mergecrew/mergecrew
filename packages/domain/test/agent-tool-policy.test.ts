/**
 * Per-kind tool policy and the non-blocking lifecycle warnings (#886).
 * The runtime side (what actually reaches the model) is pinned in
 * packages/agent-runtime/test/agent-tools.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  AGENT_KIND_WRITABLE_PATHS,
  DEFAULT_MAX_STEPS_PER_RUN,
  DEFAULT_MAX_TOOL_CALLS_PER_STEP,
  STOCK_SKILL_SIDE_EFFECTS,
  agentKindMayUseSkill,
  agentKindWritablePaths,
  customSkillNameProblem,
  customSkillWarnings,
  lifecycleSkillWarnings,
  lifecycleWarnings,
} from '../src/agent-tool-policy.js';
import { MergecrewConfig } from '../src/lifecycle.js';
import { DEFAULT_MERGECREW_YAML } from '../src/default-mergecrew-yaml.js';
import { STOCK_LIFECYCLE_TEMPLATES } from '../src/lifecycle-templates.js';
import { STOCK_CODER_AGENT } from '../src/stock-agents.js';
import { agentWritesCode } from '../src/unfinished-work.js';

const cfg = (agents: Record<string, unknown>, skills: Record<string, unknown> = {}) =>
  MergecrewConfig.parse({ version: 1, lifecycle: { workflows: [] }, agents, skills });

describe('agentKindMayUseSkill', () => {
  it('unrestricted kinds get everything they are bound to', () => {
    for (const kind of ['Coder', 'BackendEngineer', 'SRE', 'DocWriter', 'MyCustomKind']) {
      expect(agentKindMayUseSkill(kind, { name: 'repo.write_file', sideEffectClass: 'write_workspace' })).toBe(true);
      expect(agentKindMayUseSkill(kind, { name: 'tracker.create_issue', sideEffectClass: 'write_external' })).toBe(true);
    }
  });

  it('restricted kinds get read skills plus their own short list', () => {
    const w = (name: string, sideEffectClass = 'write_external') => ({ name, sideEffectClass });
    expect(agentKindMayUseSkill('QA', w('build.run_install', 'write_workspace'))).toBe(true);
    expect(agentKindMayUseSkill('QA', w('repo.write_file', 'write_workspace'))).toBe(false);
    for (const kind of ['BugTriage', 'Observation', 'DesignReviewer']) {
      expect(agentKindMayUseSkill(kind, w('tracker.create_issue'))).toBe(true);
      expect(agentKindMayUseSkill(kind, w('memory.store', 'write_workspace'))).toBe(false);
      expect(agentKindMayUseSkill(kind, w('repo.git.commit'))).toBe(false);
    }
    for (const kind of ['Planner', 'Reviewer', 'Discovery', 'PM']) {
      expect(agentKindMayUseSkill(kind, w('tracker.create_issue'))).toBe(false);
      expect(agentKindMayUseSkill(kind, w('memory.store', 'write_workspace'))).toBe(false);
      expect(agentKindMayUseSkill(kind, { name: 'repo.read_file', sideEffectClass: 'read' })).toBe(true);
    }
  });

  it('web.fetch_url reaches a restricted kind only when capped', () => {
    const fetch = { name: 'web.fetch_url', sideEffectClass: 'write_external' };
    expect(agentKindMayUseSkill('Reviewer', fetch)).toBe(false);
    expect(agentKindMayUseSkill('Reviewer', fetch, { capped: true })).toBe(true);
    expect(agentKindMayUseSkill('Reviewer', { name: 'web.smoke_check', sideEffectClass: 'write_external' })).toBe(true);
  });
});

describe('lifecycleSkillWarnings', () => {
  it('the default lifecycle has none', () => {
    expect(lifecycleSkillWarnings(MergecrewConfig.parse(parseYaml(DEFAULT_MERGECREW_YAML)))).toEqual([]);
  });

  it('a Coder binding tracker.create_issue and web.search is fine', () => {
    const c = cfg({
      coder: {
        kind: 'Coder',
        skills: ['repo.read_file', 'repo.write_file', 'tracker.create_issue', { name: 'web.search', config: { maxUses: 5 } }],
      },
    });
    expect(lifecycleSkillWarnings(c)).toEqual([]);
  });

  it('flags write skills on restricted kinds, by path, without failing validation', () => {
    const raw = {
      version: 1,
      lifecycle: { workflows: [] },
      agents: {
        pm: { kind: 'PM', skills: ['llm.draft_spec', 'memory.store'] },
        reviewer: { kind: 'Reviewer', skills: ['repo.read_file', 'web.fetch_url', 'repo.write_file'] },
        triage: { kind: 'BugTriage', skills: ['tracker.create_issue'] },
      },
    };
    expect(MergecrewConfig.safeParse(raw).success).toBe(true);
    const warnings = lifecycleSkillWarnings(MergecrewConfig.parse(raw));
    expect(warnings.map((w) => w.path)).toEqual([
      'agents.pm.skills.1',
      'agents.reviewer.skills.1',
      'agents.reviewer.skills.2',
    ]);
    expect(warnings[0]!.message).toContain('never receives "memory.store"');
    expect(warnings[1]!.message).toContain('unless it is bound with config.maxUses');
  });

  it('flags unknown skill names but not custom ones', () => {
    const c = cfg(
      { a: { kind: 'Coder', skills: ['repo.raed_file', 'acme.lookup'] } },
      { 'acme.lookup': { description: 'x', inputSchema: {} } },
    );
    expect(lifecycleSkillWarnings(c)).toEqual([
      {
        path: 'agents.a.skills.0',
        message:
          'agent "a" binds unknown skill "repo.raed_file"; it is ignored at run time (define it under skills: or check the name)',
      },
    ]);
  });
});

describe('unsupported built-in skills', () => {
  it('slack.post gets its own warning, stays reserved, and no stock lifecycle binds it', () => {
    const c = cfg({ notify: { kind: 'Coder', skills: ['repo.read_file', 'slack.post'] } });
    expect(lifecycleSkillWarnings(c)).toEqual([
      {
        path: 'agents.notify.skills.1',
        message: expect.stringContaining('binds "slack.post", which isn\'t supported yet'),
      },
    ]);
    expect(STOCK_SKILL_SIDE_EFFECTS).not.toHaveProperty('slack.post');
    expect(customSkillNameProblem('slack.post')).toMatch(/built-in skill/);
    expect(DEFAULT_MERGECREW_YAML).not.toContain('slack.post');
    for (const t of STOCK_LIFECYCLE_TEMPLATES) {
      expect(JSON.stringify(t.parsed), t.id).not.toContain('slack.post');
    }
  });
});

describe('custom skill auth', () => {
  const skill = { description: 'x', inputSchema: {}, endpoint: 'https://example.com/hook' };

  it('warns about authRef without failing validation', () => {
    const raw = {
      version: 1,
      lifecycle: { workflows: [] },
      agents: { a: { kind: 'Coder', skills: ['acme.lookup'] } },
      skills: { 'acme.lookup': { ...skill, authRef: 'ACME_TOKEN' }, 'acme.open': skill },
    };
    expect(MergecrewConfig.safeParse(raw).success).toBe(true);
    const c = MergecrewConfig.parse(raw);
    expect(customSkillWarnings(c)).toEqual([
      {
        path: 'skills.acme.lookup.authRef',
        segments: ['skills', 'acme.lookup', 'authRef'],
        message: expect.stringContaining("auth for custom skills isn't supported yet"),
      },
    ]);
    expect(lifecycleSkillWarnings(c)).toEqual([]);
    expect(lifecycleWarnings(c).map((w) => w.path)).toEqual(['skills.acme.lookup.authRef']);
  });

  it('an empty authRef is not a warning', () => {
    expect(customSkillWarnings(cfg({}, { 'acme.lookup': { ...skill, authRef: '' } }))).toEqual([]);
  });
});

describe('writable paths and loop limits', () => {
  it('only DocWriter is limited, to docs', () => {
    expect(Object.keys(AGENT_KIND_WRITABLE_PATHS)).toEqual(['DocWriter']);
    expect(agentKindWritablePaths('DocWriter')).toContain('docs/**');
    expect(agentKindWritablePaths('Coder')).toBeUndefined();
    expect(agentKindWritablePaths('constructor')).toBeUndefined();
  });

  it('agents without explicit limits get the documented defaults', () => {
    const a = cfg({ a: { kind: 'Coder' } }).agents.a!;
    expect(a.maxStepsPerRun).toBe(DEFAULT_MAX_STEPS_PER_RUN);
    expect(a.maxToolCallsPerStep).toBe(DEFAULT_MAX_TOOL_CALLS_PER_STEP);
    expect(DEFAULT_MAX_TOOL_CALLS_PER_STEP).toBeGreaterThan(8);
  });
});

describe('repo.delete_file and repo.move_file', () => {
  const skills = ['repo.delete_file', 'repo.move_file'];

  it('are write skills: code-writing kinds get them, read-only kinds never do', () => {
    for (const name of skills) {
      const sideEffectClass = STOCK_SKILL_SIDE_EFFECTS[name]!;
      expect(sideEffectClass).toBe('write_workspace');
      for (const kind of ['Coder', 'BackendEngineer', 'FrontendEngineer', 'DocWriter']) {
        expect(agentKindMayUseSkill(kind, { name, sideEffectClass })).toBe(true);
      }
      for (const kind of [
        'Planner',
        'Reviewer',
        'Discovery',
        'PM',
        'QA',
        'DesignReviewer',
        'Observation',
        'BugTriage',
      ]) {
        expect(agentKindMayUseSkill(kind, { name, sideEffectClass })).toBe(false);
      }
    }
  });

  it('are bound wherever repo.edit_file is, in the stock Coder and every stock template', () => {
    for (const name of skills) expect(STOCK_CODER_AGENT.skills).toContain(name);
    for (const t of STOCK_LIFECYCLE_TEMPLATES) {
      for (const [ref, agent] of Object.entries(t.parsed.agents ?? {})) {
        const bound = (agent.skills ?? []).map((s) => (typeof s === 'string' ? s : s.name));
        for (const name of skills) {
          if (bound.includes('repo.edit_file')) expect(bound, `${t.id}.${ref}`).toContain(name);
          else expect(bound, `${t.id}.${ref}`).not.toContain(name);
        }
      }
      expect(lifecycleSkillWarnings(t.parsed as never), t.id).toEqual([]);
    }
  });

  it('count as code-writing skills (unfinished work is saved)', () => {
    expect(agentWritesCode('Coder', ['repo.read_file', 'repo.delete_file'])).toBe(true);
    expect(agentWritesCode('Coder', ['repo.move_file'])).toBe(true);
    expect(agentWritesCode('Reviewer', ['repo.delete_file'])).toBe(false);
  });
});
