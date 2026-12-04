/**
 * Custom (mergecrew.yaml) skills never replace a built-in skill or take a
 * name reserved for built-in skills, even when a stored lifecycle predates
 * the validation that refuses them.
 */
import { describe, expect, it } from 'vitest';
import { SkillExecutor, buildHttpSkill, stockSkills } from '../src/index.js';

const custom = (name: string) =>
  buildHttpSkill(name, {
    description: 'custom',
    inputSchema: {},
    endpoint: 'https://example.com/hook',
    sideEffectClass: 'read',
  });

describe('SkillExecutor.registerCustom', () => {
  it('keeps the built-in skill when a custom skill has its name', () => {
    const ex = new SkillExecutor();
    ex.registerAll(stockSkills);
    const builtin = ex.get('repo.read_file');
    expect(ex.registerCustom(custom('repo.read_file'))).toMatch(/built-in skill/);
    expect(ex.get('repo.read_file')).toBe(builtin);
  });

  it('refuses reserved prefixes even when no built-in skill has that name', () => {
    const ex = new SkillExecutor();
    ex.registerAll(stockSkills);
    expect(ex.registerCustom(custom('deploy.staging'))).toMatch(/reserved prefix/);
    expect(ex.has('deploy.staging')).toBe(false);
  });

  it('registers other custom skills', () => {
    const ex = new SkillExecutor();
    ex.registerAll(stockSkills);
    expect(ex.registerCustom(custom('acme.lookup'))).toBeNull();
    expect(ex.has('acme.lookup')).toBe(true);
  });
});
