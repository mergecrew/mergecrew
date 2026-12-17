/**
 * The runtime tool filter and lifecycle validation agree (#886).
 *
 * `toolsForAgent` decides what reaches the model; `lifecycleSkillWarnings`
 * flags what won't. Both read the same per-kind table in
 * `@mergecrew/domain`, and these tests pin that:
 *   - every skill bound in the default lifecycle (and the other stock
 *     templates) reaches its agent;
 *   - for any kind and any stock skill, a binding either reaches the
 *     agent or validation warns about it, never neither or both (an
 *     unsupported built-in skill such as `slack.post` never reaches it);
 *   - no agent's prompt names a tool it doesn't get.
 */
import { describe, expect, it } from 'vitest';
import {
  PROVIDER_NATIVE_SKILLS,
  RESTRICTED_AGENT_KIND_TOOLS,
  STOCK_AGENTS_BY_REF,
  STOCK_LIFECYCLE_TEMPLATES,
  STOCK_SKILL_SIDE_EFFECTS,
  UNSUPPORTED_STOCK_SKILLS,
  MergecrewConfig,
  findStockLifecycleTemplate,
  lifecycleSkillWarnings,
  type AgentDefinition,
} from '@mergecrew/domain';
import { SkillExecutor, stockSkills } from '@mergecrew/skills';
import {
  BACKEND_ENGINEER_SYSTEM_PROMPT,
  BUG_TRIAGE_SYSTEM_PROMPT,
  CODER_SYSTEM_PROMPT,
  DESIGN_REVIEWER_SYSTEM_PROMPT,
  DISCOVERY_SYSTEM_PROMPT,
  DOC_WRITER_SYSTEM_PROMPT,
  FRONTEND_ENGINEER_SYSTEM_PROMPT,
  OBSERVATION_SYSTEM_PROMPT,
  PLANNER_SYSTEM_PROMPT,
  PM_SYSTEM_PROMPT,
  QA_SYSTEM_PROMPT,
  REVIEWER_SYSTEM_PROMPT,
  SRE_SYSTEM_PROMPT,
  toolsForAgent,
} from '../src/loop.js';

const registry = new SkillExecutor();
registry.registerAll(stockSkills);

const STOCK_PROMPTS: Record<string, string> = {
  Planner: PLANNER_SYSTEM_PROMPT,
  Coder: CODER_SYSTEM_PROMPT,
  Reviewer: REVIEWER_SYSTEM_PROMPT,
  Discovery: DISCOVERY_SYSTEM_PROMPT,
  PM: PM_SYSTEM_PROMPT,
  BackendEngineer: BACKEND_ENGINEER_SYSTEM_PROMPT,
  FrontendEngineer: FRONTEND_ENGINEER_SYSTEM_PROMPT,
  QA: QA_SYSTEM_PROMPT,
  SRE: SRE_SYSTEM_PROMPT,
  DesignReviewer: DESIGN_REVIEWER_SYSTEM_PROMPT,
  Observation: OBSERVATION_SYSTEM_PROMPT,
  BugTriage: BUG_TRIAGE_SYSTEM_PROMPT,
  DocWriter: DOC_WRITER_SYSTEM_PROMPT,
};

const names = (skills: AgentDefinition['skills']) => skills.map((s) => (typeof s === 'string' ? s : s.name));

/** Skills the model is given: registry tools plus provider-native ones. */
function received(agent: AgentDefinition): Set<string> {
  const got = new Set(toolsForAgent(agent, registry).map((t) => t.name));
  for (const n of names(agent.skills)) if (PROVIDER_NATIVE_SKILLS.has(n)) got.add(n);
  return got;
}

const defaultCfg = MergecrewConfig.parse(findStockLifecycleTemplate('roster')!.parsed);

describe('default lifecycle: every bound skill reaches its agent', () => {
  for (const [ref, agent] of Object.entries(defaultCfg.agents)) {
    it(`${ref} (${agent.kind})`, () => {
      expect([...received(agent)].sort()).toEqual([...names(agent.skills)].sort());
    });
  }

  it('validation has nothing to say about it', () => {
    expect(lifecycleSkillWarnings(defaultCfg)).toEqual([]);
  });

  it('sets explicit loop limits on every agent', () => {
    const raw = findStockLifecycleTemplate('roster')!.sourceYaml;
    for (const ref of Object.keys(defaultCfg.agents)) {
      const block = raw.split(`\n  ${ref}:\n`)[1]!.split(/\n {2}[a-z_]+:\n/)[0]!;
      expect(block, ref).toMatch(/maxStepsPerRun: \d+/);
      expect(block, ref).toMatch(/maxToolCallsPerStep: \d+/);
    }
    for (const ref of ['backend_engineer', 'frontend_engineer']) {
      expect(defaultCfg.agents[ref]!.maxToolCallsPerStep).toBeGreaterThanOrEqual(60);
    }
  });
});

describe('stock templates and stock agents', () => {
  for (const tpl of STOCK_LIFECYCLE_TEMPLATES) {
    it(`${tpl.id}: every bound skill reaches its agent`, () => {
      const cfg = MergecrewConfig.parse(tpl.parsed);
      for (const agent of Object.values(cfg.agents)) {
        expect([...received(agent)].sort()).toEqual([...names(agent.skills)].sort());
      }
      expect(lifecycleSkillWarnings(cfg)).toEqual([]);
    });
  }

  it('careful stock agents', () => {
    for (const agent of Object.values(STOCK_AGENTS_BY_REF)) {
      expect([...received(agent)].sort()).toEqual([...names(agent.skills)].sort());
    }
  });
});

describe('a binding reaches the agent exactly when validation does not warn', () => {
  const kinds = [...Object.keys(RESTRICTED_AGENT_KIND_TOOLS), 'Coder', 'BackendEngineer', 'DocWriter', 'Custom'];
  const bindings: AgentDefinition['skills'] = [];
  for (const name of [
    ...Object.keys(STOCK_SKILL_SIDE_EFFECTS),
    ...Object.keys(UNSUPPORTED_STOCK_SKILLS),
  ]) {
    bindings.push(name, { name, config: { maxUses: 3 } });
  }
  for (const kind of kinds) {
    it(kind, () => {
      for (const binding of bindings) {
        const agent: AgentDefinition = MergecrewConfig.parse({
          version: 1,
          lifecycle: { workflows: [] },
          agents: { a: { kind, skills: [binding] } },
        }).agents.a!;
        const reaches = toolsForAgent(agent, registry).length === 1;
        const warned = lifecycleSkillWarnings({ agents: { a: agent }, skills: {} }).length > 0;
        expect({ binding, reaches, warned }).toEqual({ binding, reaches, warned: !reaches });
      }
    });
  }

  it('custom skills use their declared side-effect class', () => {
    const cfg = MergecrewConfig.parse({
      version: 1,
      lifecycle: { workflows: [] },
      agents: { r: { kind: 'Reviewer', skills: ['acme.lookup', 'acme.post'] } },
      skills: {
        'acme.lookup': { description: 'x', inputSchema: {} },
        'acme.post': { description: 'x', inputSchema: {}, sideEffectClass: 'write_external' },
      },
    });
    expect(lifecycleSkillWarnings(cfg).map((w) => w.path)).toEqual(['agents.r.skills.1']);
  });
});

/** Stock skill names, plus provider-native ones, that appear in a prompt. */
function toolsNamedIn(prompt: string): string[] {
  const known = new Set([...Object.keys(STOCK_SKILL_SIDE_EFFECTS), ...PROVIDER_NATIVE_SKILLS]);
  const found = new Set<string>();
  for (const m of prompt.matchAll(/\b[a-z]+(?:\.[a-z_]+)+\b/g)) if (known.has(m[0])) found.add(m[0]);
  return [...found];
}

describe('prompts only name tools the agent receives', () => {
  for (const [ref, agent] of Object.entries(defaultCfg.agents)) {
    const got = received(agent);
    it(`${ref}: lifecycle prompt`, () => {
      const prompt = agent.systemPrompt ?? '';
      for (const tool of toolsNamedIn(prompt)) expect(got, `${ref} prompt names ${tool}`).toContain(tool);
      if (!got.has('memory.store')) {
        expect(prompt).not.toMatch(/\bstore\b[^.]*\bmemory\b|memory note/i);
      }
    });
    it(`${ref}: built-in prompt for ${agent.kind}`, () => {
      const prompt = STOCK_PROMPTS[agent.kind]!;
      for (const tool of toolsNamedIn(prompt)) expect(got, `${agent.kind} prompt names ${tool}`).toContain(tool);
      if (!got.has('memory.store')) {
        expect(prompt).not.toMatch(/\bstore\b[^.]*\bmemory\b|memory note/i);
      }
    });
  }

  it('a restricted kind is never told to use a tool it can never have', () => {
    for (const [kind, extra] of Object.entries(RESTRICTED_AGENT_KIND_TOOLS)) {
      const prompt = STOCK_PROMPTS[kind]!;
      for (const tool of toolsNamedIn(prompt)) {
        const cls = STOCK_SKILL_SIDE_EFFECTS[tool];
        const ok = cls === 'read' || extra.includes(tool) || tool.startsWith('web.') || PROVIDER_NATIVE_SKILLS.has(tool);
        expect(ok, `${kind} prompt names ${tool}`).toBe(true);
      }
    }
  });
});
