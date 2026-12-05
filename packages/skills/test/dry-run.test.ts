/**
 * Dry run covers agent tools: in a dry-run project the executor skips
 * every skill whose effect would leave the run (push, pull request,
 * deploy, tracker writes, messages, custom HTTP skills that write) and
 * hands the model a "skipped" result instead of an error. Read and
 * workspace skills, and the few `write_external` skills that stay local
 * or only read, keep running.
 */
import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  HmacPolicyEngine,
  SkillExecutor,
  SkillNotAuthorizedError,
  buildHttpSkill,
  skippedInDryRun,
  stockSkills,
  type AnySkill,
  type SkillExecutionContext,
} from '../src/index.js';

function buildCtx(over: Partial<SkillExecutionContext> = {}): SkillExecutionContext {
  return {
    organizationId: 'org',
    projectId: 'proj',
    abortSignal: new AbortController().signal,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    adapters: {},
    ...over,
  };
}

function fakeSkill(
  name: string,
  sideEffectClass: AnySkill['sideEffectClass'],
  extra: Partial<AnySkill> = {},
) {
  const execute = vi.fn(async () => ({ output: { ran: true }, brief: `${name} ran` }));
  const skill: AnySkill = {
    name,
    description: 'test',
    inputSchema: {},
    sideEffectClass,
    capabilities: [],
    execute,
    ...extra,
  };
  return { skill, execute };
}

describe('dry run in the skill executor', () => {
  it('skips a write_external tool in dry run and tells the model why', async () => {
    const { skill, execute } = fakeSkill('repo.git.open_pr', 'write_external');
    const ex = new SkillExecutor({ requirePolicyForHighImpact: false });
    ex.register(skill);

    const r = await ex.execute(
      'repo.git.open_pr',
      { title: 't', body: 'b' },
      buildCtx({ dryRun: true }),
    );

    expect(execute).not.toHaveBeenCalled();
    expect(r.brief).toBe('dry run: repo.git.open_pr skipped');
    expect(r.output).toMatchObject({ skipped: true, reason: 'dry_run' });
    expect((r.output as { message: string }).message).toContain('dry run');
  });

  it('runs the same tool when the project is not in dry run', async () => {
    const { skill, execute } = fakeSkill('repo.git.open_pr', 'write_external');
    const ex = new SkillExecutor({ requirePolicyForHighImpact: false });
    ex.register(skill);

    for (const dryRun of [false, undefined]) {
      const r = await ex.execute('repo.git.open_pr', {}, buildCtx({ dryRun }));
      expect(r.brief).toBe('repo.git.open_pr ran');
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('skips irreversible tools, even one marked runsInDryRun', async () => {
    const { skill, execute } = fakeSkill('deploy.prod', 'irreversible', { runsInDryRun: true });
    const ex = new SkillExecutor({ requirePolicyForHighImpact: false });
    ex.register(skill);
    const r = await ex.execute('deploy.prod', {}, buildCtx({ dryRun: true }));
    expect(r.brief).toBe('dry run: deploy.prod skipped');
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps read, write_workspace and runsInDryRun tools running', async () => {
    const ex = new SkillExecutor({ requirePolicyForHighImpact: false });
    const skills = [
      fakeSkill('repo.read_file', 'read'),
      fakeSkill('repo.write_file', 'write_workspace'),
      fakeSkill('repo.git.commit', 'write_external', { runsInDryRun: true }),
    ];
    for (const { skill } of skills) ex.register(skill);
    for (const { skill, execute } of skills) {
      const r = await ex.execute(skill.name, {}, buildCtx({ dryRun: true }));
      expect(r.brief).toBe(`${skill.name} ran`);
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  it('skips a custom HTTP skill that writes, without calling its endpoint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ex = new SkillExecutor();
    ex.registerCustom(
      buildHttpSkill('acme.notify', {
        description: 'notify',
        inputSchema: {},
        sideEffectClass: 'write_external',
        endpoint: 'https://hooks.example.test/notify',
      } as any),
    );
    const r = await ex.execute('acme.notify', {}, buildCtx({ dryRun: true }));
    expect(r.brief).toBe('dry run: acme.notify skipped');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('still refuses a tool the agent may not call, before the dry-run skip', async () => {
    const { skill } = fakeSkill('repo.git.open_pr', 'write_external');
    const ex = new SkillExecutor({ policy: new HmacPolicyEngine({ signingKey: randomBytes(32) }) });
    ex.register(skill);
    await expect(
      ex.execute(
        'repo.git.open_pr',
        {},
        buildCtx({ dryRun: true, agentKind: 'Planner', allowedSkills: [] }),
      ),
    ).rejects.toBeInstanceOf(SkillNotAuthorizedError);
  });
});

describe('stock skills in dry run', () => {
  it('skips exactly the stock skills that write outside the run', () => {
    // A new write_external stock skill lands here and needs a decision:
    // does its effect leave the run (skip) or not (`runsInDryRun`)?
    const skipped = stockSkills
      .filter(skippedInDryRun)
      .map((s) => s.name)
      .sort();
    expect(skipped).toEqual([
      'deploy.dev',
      'deploy.prod',
      'email.send_to_org_owner',
      'repo.git.comment_pr',
      'repo.git.open_pr',
      'repo.git.revert_pr',
      'slack.post',
      'tracker.comment_issue',
      'tracker.create_issue',
    ]);
  });

  it('never marks a read or workspace skill as skipped', () => {
    for (const s of stockSkills) {
      if (s.sideEffectClass === 'read' || s.sideEffectClass === 'write_workspace') {
        expect(skippedInDryRun(s)).toBe(false);
      }
    }
  });
});
