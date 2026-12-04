import { describe, expect, it } from 'vitest';
import { projectChecklist } from '../src/lib/project-checklist';
import type { RunBlocker, RunReadiness } from '../src/lib/run-readiness';

const opts = { orgSlug: 'acme', projectSlug: 'shop', hasRun: false };

function readiness(
  blockers: Array<Pick<RunBlocker, 'code' | 'area' | 'message'>>,
  extra: Partial<RunReadiness> = {},
): RunReadiness {
  const paused = blockers.some((b) => b.area === 'pause');
  return {
    runnable: blockers.length === 0,
    status: paused ? 'paused' : blockers.length ? 'setup_incomplete' : 'active',
    paused,
    pausedScope: null,
    pausedReason: null,
    blockers: blockers.map((b) => ({ ...b, scope: 'project' as const })),
    ...extra,
  };
}

describe('projectChecklist (#874)', () => {
  it('lists every setup area and says what is missing, with a real link', () => {
    const c = projectChecklist(
      readiness([
        { code: 'runner_profile_missing', area: 'runner', message: 'no runner is connected' },
        { code: 'repo_not_connected', area: 'repo', message: 'connect a GitHub repo' },
        { code: 'dev_target_missing', area: 'dev_target', message: 'add a dev deploy target' },
      ]),
      opts,
    );
    expect(c.kind).toBe('setup');
    if (c.kind !== 'setup') return;
    expect(c.items.map((i) => [i.key, i.done])).toEqual([
      ['runner', false],
      ['llm', true],
      ['repo', false],
      ['dev_target', false],
      ['lifecycle', true],
    ]);
    expect(c.ready).toBe(2);
    const repo = c.items.find((i) => i.key === 'repo')!;
    expect(repo.href).toBe('/orgs/acme/projects/shop/settings#repository');
    expect(repo.reason).toBe('Connect a GitHub repo.');
    expect(c.items.find((i) => i.key === 'dev_target')!.href).toBe(
      '/orgs/acme/projects/shop/settings#deploy-targets',
    );
    expect(c.items.find((i) => i.key === 'runner')!.href).toBe('/orgs/acme/settings/runner');
  });

  it('never mentions "Settings → Integrations"', () => {
    const c = projectChecklist(
      readiness([{ code: 'repo_not_connected', area: 'repo', message: 'connect a GitHub repo' }]),
      opts,
    );
    expect(JSON.stringify(c)).not.toMatch(/Integrations/);
  });

  it('offers the first run once the project is runnable, instead of claiming runs are disabled', () => {
    expect(projectChecklist(readiness([]), opts)).toEqual({ kind: 'first_run' });
  });

  it('shows nothing once the project is set up and has run', () => {
    expect(projectChecklist(readiness([]), { ...opts, hasRun: true })).toEqual({ kind: 'none' });
  });

  it('leaves a pause and the spend limit to their own banners', () => {
    expect(
      projectChecklist(
        readiness([
          { code: 'runs_paused_project', area: 'pause', message: 'runs paused for this project' },
          {
            code: 'spend_limit_reached',
            area: 'spend',
            message: 'the org reached its monthly spend limit',
          },
        ]),
        opts,
      ),
    ).toEqual({ kind: 'none' });
  });

  it('shows nothing for the demo or without readiness', () => {
    expect(projectChecklist(readiness([], { status: 'demo' }), opts)).toEqual({ kind: 'none' });
    expect(projectChecklist(null, opts)).toEqual({ kind: 'none' });
  });
});
