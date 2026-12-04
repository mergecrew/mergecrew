import { describe, expect, it } from 'vitest';
import {
  canReopenStep,
  setupCardDismissKey,
  wizardRowStates,
  wizardStepHref,
} from '../src/lib/setup-nav';

type S = { key: string; status: 'complete' | 'pending' };
const steps = (statuses: Array<S['status']>): S[] =>
  [
    'llm_provider',
    'runner_profile',
    'first_project',
    'connected_repo',
    'deploy_target',
    'promotion_strategy',
  ].map((key, i) => ({ key, status: statuses[i]! }));

describe('setup card dismissal (#879)', () => {
  it('is remembered per org', () => {
    expect(setupCardDismissKey('acme')).not.toBe(setupCardDismissKey('beta'));
  });
});

describe('wizardRowStates (#879)', () => {
  it('keeps a finished step finished even after a pending one', () => {
    // A trusted org: runner done, LLM still pending.
    const s = steps(['pending', 'complete', 'pending', 'pending', 'pending', 'pending']);
    expect(wizardRowStates(s, { hasProject: false })).toEqual([
      'active',
      'complete',
      'upcoming',
      'locked',
      'locked',
      'locked',
    ]);
  });

  it('only locks project steps while there is no project', () => {
    const s = steps(['complete', 'complete', 'complete', 'pending', 'pending', 'pending']);
    expect(wizardRowStates(s, { hasProject: true })).toEqual([
      'complete',
      'complete',
      'complete',
      'active',
      'upcoming',
      'upcoming',
    ]);
  });

  it('reopens a finished step with ?step=', () => {
    const s = steps(['complete', 'complete', 'complete', 'pending', 'pending', 'pending']);
    const states = wizardRowStates(s, { hasProject: true, requestedStep: 'llm_provider' });
    expect(states[0]).toBe('active');
    expect(states[3]).toBe('upcoming');
  });

  it("doesn't reopen project creation, or a project step without a project", () => {
    const done = steps(['complete', 'complete', 'complete', 'complete', 'complete', 'complete']);
    expect(
      wizardRowStates(done, { hasProject: true, requestedStep: 'first_project' }),
    ).not.toContain('active');
    expect(canReopenStep('first_project')).toBe(false);
    const noProject = steps(['complete', 'complete', 'pending', 'pending', 'pending', 'pending']);
    expect(
      wizardRowStates(noProject, { hasProject: false, requestedStep: 'deploy_target' })[2],
    ).toBe('active');
  });

  it('links to a step', () => {
    expect(wizardStepHref('acme', 'deploy_target')).toBe(
      '/orgs/acme/onboarding?step=deploy_target',
    );
  });
});
