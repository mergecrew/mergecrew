/**
 * Backlog mode in the agent runtime: the tracker skills are granted to a
 * backlog-mode step only, and the prompts keep plans and backlogs in
 * tracker issues, never in repository markdown.
 */
import { describe, expect, it } from 'vitest';
import { BACKLOG_MODE_SKILLS, type AgentDefinition } from '@mergecrew/domain';
import { SkillExecutor, stockSkills } from '@mergecrew/skills';
import {
  CODER_SYSTEM_PROMPT,
  FOLLOW_UPS_AS_ISSUES,
  PLANNER_BACKLOG_SYSTEM_PROMPT,
  PLANNER_SYSTEM_PROMPT,
  PLANS_AS_ISSUES,
  toolsForAgent,
} from '../src/index.js';

const registry = new SkillExecutor();
registry.registerAll(stockSkills);

const planner = (skills: AgentDefinition['skills']): Pick<AgentDefinition, 'kind' | 'skills'> => ({
  kind: 'Planner',
  skills,
});
const toolNames = (agent: Pick<AgentDefinition, 'kind' | 'skills'>, granted?: readonly string[]) =>
  toolsForAgent(agent, registry, { granted }).map((t) => t.name);

describe('backlog-mode skill grant', () => {
  it('a Planner never gets tracker.create_issue from its bindings alone', () => {
    const tools = toolNames(planner(['repo.read_file', 'tracker.create_issue']));
    expect(tools).toEqual(['repo.read_file']);
  });

  it('a backlog-mode step gets the granted tracker skills, bound or not, once each', () => {
    const tools = toolNames(
      planner(['repo.read_file', 'tracker.list_issues', 'tracker.create_issue']),
      BACKLOG_MODE_SKILLS,
    );
    expect(tools).toEqual(['repo.read_file', 'tracker.list_issues', 'tracker.create_issue']);
    expect(toolNames(planner(['repo.read_file']), BACKLOG_MODE_SKILLS)).toEqual([
      'repo.read_file',
      'tracker.list_issues',
      'tracker.create_issue',
    ]);
  });

  it('the grant adds only the granted skills; other write skills stay filtered', () => {
    const tools = toolNames(planner(['repo.read_file', 'repo.write_file']), BACKLOG_MODE_SKILLS);
    expect(tools).not.toContain('repo.write_file');
  });

  it('a granted skill the registry lacks is skipped', () => {
    expect(toolNames(planner([]), ['tracker.nope'])).toEqual([]);
  });
});

describe('backlog-mode prompt', () => {
  it('files issues with a goal, files, steps, checks and dependencies, and never writes code or md backlogs', () => {
    const p = PLANNER_BACKLOG_SYSTEM_PROMPT;
    expect(p).toMatch(/BACKLOG MODE/);
    expect(p).toMatch(/tracker\.list_issues/);
    expect(p).toMatch(/tracker\.create_issue/);
    expect(p).toMatch(/maxIssues/);
    for (const part of ['Goal', 'Files to change', 'Steps', 'Acceptance checks', 'Depends on: #']) {
      expect(p).toContain(part);
    }
    expect(p).toMatch(/do NOT write code/);
    expect(p).toMatch(/Never create BACKLOG \/ TODO \/ ROADMAP or other markdown files/);
    expect(p).toMatch(/Final message: a short list of the issues you filed/);
  });
});

describe('plans and backlogs live in issues, not repository markdown', () => {
  it('is in the Planner and Coder default prompts', () => {
    expect(PLANNER_SYSTEM_PROMPT).toContain(PLANS_AS_ISSUES);
    expect(CODER_SYSTEM_PROMPT).toContain(FOLLOW_UPS_AS_ISSUES);
    expect(FOLLOW_UPS_AS_ISSUES).toMatch(
      /Plans, backlogs and TODO lists are tracked in tracker issues, never in repository markdown/,
    );
  });
});
