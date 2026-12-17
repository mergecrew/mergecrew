import { describe, expect, it } from 'vitest';
import {
  blockerHref,
  orgStatusTile,
  projectStatusTile,
  readinessLabel,
  runNowDisabledReason,
  type RunReadiness,
} from '../src/lib/run-readiness';

const ACTIVE: RunReadiness = {
  runnable: true,
  status: 'active',
  paused: false,
  pausedScope: null,
  pausedReason: null,
  blockers: [],
};

const blocker = (code: string, message: string, area = 'runner') => ({
  code,
  area,
  scope: 'org' as const,
  message,
});

describe('project status', () => {
  it('sidebar label and Status tile come from the same readiness', () => {
    const setup: RunReadiness = {
      ...ACTIVE,
      runnable: false,
      status: 'setup_incomplete',
      blockers: [
        blocker('runner_profile_missing', 'configure a runner profile'),
        blocker('llm_provider_missing', 'add an LLM provider', 'llm'),
      ],
    };
    expect(readinessLabel(setup.status)).toBe('setup incomplete');
    expect(projectStatusTile(setup, { enabled: true })).toEqual({
      value: 'Setup incomplete',
      note: 'Configure a runner profile (+1 more)',
      tone: 'energy',
    });
    expect(runNowDisabledReason(setup)).toBe('Configure a runner profile.');
  });

  it('never says "Resume" for missing setup, and points an org pause at the org dashboard', () => {
    const orgPaused: RunReadiness = {
      ...ACTIVE,
      runnable: false,
      status: 'paused',
      paused: true,
      pausedScope: 'org',
      pausedReason: 'incident',
      blockers: [blocker('runs_paused_org', 'runs paused org-wide: incident', 'pause')],
    };
    expect(projectStatusTile(orgPaused, null).note).toBe(
      'Org-wide pause — lift it from the org dashboard',
    );
    expect(projectStatusTile({ ...orgPaused, pausedScope: 'project' }, null).note).toBe(
      'Resume in actions above',
    );
    expect(runNowDisabledReason(orgPaused)).toBe('Runs paused org-wide: incident.');
  });

  it('a demo project reads demo, never active or paused', () => {
    const demo: RunReadiness = {
      ...ACTIVE,
      runnable: false,
      status: 'demo',
      blockers: [blocker('demo_project', 'this is a read-only demo project', 'demo')],
    };
    expect(readinessLabel('demo')).toBe('demo · read-only');
    expect(projectStatusTile(demo, { enabled: true }).value).toBe('Demo');
  });

  it('active: schedule armed only when the schedule is on', () => {
    expect(runNowDisabledReason(ACTIVE)).toBeNull();
    expect(projectStatusTile(ACTIVE, { enabled: true })).toEqual({
      value: 'Active',
      note: 'Schedule armed',
      tone: 'accent',
    });
    expect(projectStatusTile(ACTIVE, { enabled: false }).note).toBe('Schedule off — Run now only');
    expect(projectStatusTile(null, null).value).toBe('—');
  });
});

describe('org status', () => {
  it('a new org that cannot run is not "running"', () => {
    const tile = orgStatusTile({
      ...ACTIVE,
      runnable: false,
      status: 'setup_incomplete',
      blockers: [blocker('runner_profile_missing', 'configure a runner profile')],
    });
    expect(tile).toEqual({
      value: 'setup incomplete',
      note: 'Configure a runner profile',
      tone: 'energy',
    });
    expect(orgStatusTile(ACTIVE)).toEqual({ value: 'active', tone: 'positive' });
  });
});

describe('blockerHref', () => {
  it('links each blocker to where it is fixed', () => {
    expect(blockerHref('runner_not_checked_in', 'acme')).toBe('/orgs/acme/settings/runner-agents');
    expect(blockerHref('runner_offline', 'acme')).toBe('/orgs/acme/settings/runner-agents');
    expect(blockerHref('runner_profile_missing', 'acme')).toBe('/orgs/acme/settings/runner');
    expect(blockerHref('llm_provider_missing', 'acme')).toBe('/orgs/acme/settings#providers');
    expect(blockerHref('repo_not_connected', 'acme', 'web')).toBe(
      '/orgs/acme/projects/web/settings#repository',
    );
    expect(blockerHref('lifecycle_missing', 'acme', 'web')).toBe(
      '/orgs/acme/projects/web/lifecycle',
    );
    expect(blockerHref('repo_not_connected', 'acme')).toBeNull();
    expect(blockerHref('unknown', 'acme', 'web')).toBeNull();
  });
});
