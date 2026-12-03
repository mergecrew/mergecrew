/**
 * Conditional agents (`runWhen.changedPaths`) and the specialist review
 * chain: the pure decisions the runner and orchestrator share.
 */
import { describe, expect, it } from 'vitest';
import {
  evaluateRunWhen,
  nextSpecialistReviewer,
  reviewersStillPending,
  specialistReviewerRefs,
  workflowReviewerRefs,
} from '../src/conditional-agents.js';
import { matchChangedPaths, validatePathGlob } from '../src/path-glob.js';
import { MergecrewConfig } from '../src/lifecycle.js';

const SECURITY = ['src/auth/session.ts', 'src/auth/login.ts', 'src/billing/charge*.ts'];
const SOURCES = ['docs/specs/**', 'src/specs/**', 'data/prices*.csv'];

const cfg = MergecrewConfig.parse({
  version: 1,
  lifecycle: {
    workflows: [
      {
        id: 'multi-agent',
        agents: ['planner', 'coder', 'reviewer', 'security-reviewer', 'source-checker'],
      },
    ],
  },
  agents: {
    'security-reviewer': { kind: 'Reviewer', runWhen: { changedPaths: SECURITY } },
    'source-checker': { kind: 'Reviewer', runWhen: { changedPaths: SOURCES } },
  },
});

describe('evaluateRunWhen', () => {
  it('runs an agent without runWhen', () => {
    expect(evaluateRunWhen(undefined, ['README.md']).run).toBe(true);
  });

  it('skips when no changed path matches, with the reason', () => {
    const d = evaluateRunWhen({ changedPaths: SECURITY }, ['src/pages/home.tsx', 'README.md']);
    expect(d.run).toBe(false);
    expect(d.reason).toBe('none of the 2 changed path(s) match runWhen.changedPaths');
  });

  it('skips when the run changed nothing', () => {
    const d = evaluateRunWhen({ changedPaths: SOURCES }, []);
    expect(d).toEqual({ run: false, matchedPaths: [], reason: 'no changed paths in this run' });
  });

  it('runs when a path matches, and names the matches', () => {
    const d = evaluateRunWhen({ changedPaths: SECURITY }, ['README.md', 'src/billing/charge-refund.ts']);
    expect(d.run).toBe(true);
    expect(d.matchedPaths).toEqual(['src/billing/charge-refund.ts']);
    expect(d.reason).toContain('src/billing/charge-refund.ts');
  });

  it('matches ** globs across directories and dotfiles', () => {
    expect(matchChangedPaths(SOURCES, ['docs/specs/queue/.notes.md', 'data/prices-2026.csv'])).toEqual([
      'docs/specs/queue/.notes.md',
      'data/prices-2026.csv',
    ]);
  });

  it('fails open (runs) when changed paths are unknown', () => {
    const d = evaluateRunWhen({ changedPaths: SECURITY }, null);
    expect(d.run).toBe(true);
    expect(d.reason).toContain('unavailable');
  });
});

describe('validatePathGlob', () => {
  it.each([
    ['src/auth/session.ts'],
    ['docs/specs/**'],
    ['data/prices*.csv'],
    ['src/{a,b}/*.ts'],
    ['src/[ab]*.ts'],
  ])('accepts %s', (g) => {
    expect(validatePathGlob(g)).toBeNull();
  });

  it.each([
    ['', 'glob is empty'],
    ['/src/x.ts', 'repo-relative'],
    ['src/../x.ts', '".." segments'],
    ['src/{a,b.ts', 'unbalanced "{}"'],
    ['src/[ab.ts', 'unbalanced "[]"'],
    ['src\\x.ts', 'use "/"'],
    [' src/x.ts', 'whitespace'],
  ])('rejects %j', (g, msg) => {
    expect(validatePathGlob(g)).toContain(msg);
  });
});

describe('review chain', () => {
  it('lists the workflow reviewers in order', () => {
    expect(workflowReviewerRefs(cfg, 'multi-agent')).toEqual([
      'reviewer',
      'security-reviewer',
      'source-checker',
    ]);
    expect(workflowReviewerRefs(cfg, 'nope')).toEqual([]);
  });

  it('specialists are the reviewers not bound to a graph node', () => {
    expect(specialistReviewerRefs(cfg, 'multi-agent', ['planner', 'coder', 'reviewer'])).toEqual([
      'security-reviewer',
      'source-checker',
    ]);
  });

  it('walks the chain: graph reviewer → each specialist → done', () => {
    const chain = ['security-reviewer', 'source-checker'];
    expect(nextSpecialistReviewer(chain, 'reviewer')).toBe('security-reviewer');
    expect(nextSpecialistReviewer(chain, 'security-reviewer')).toBe('source-checker');
    expect(nextSpecialistReviewer(chain, 'source-checker')).toBeNull();
    expect(nextSpecialistReviewer([], 'reviewer')).toBeNull();
  });

  it('only applicable, not-yet-approved reviewers block ready', () => {
    const others = ['reviewer', 'security-reviewer', 'source-checker'];
    const changed = ['src/specs/queue.ts'];
    expect(
      reviewersStillPending({ reviewerRefs: others, agents: cfg.agents, changedPaths: changed, approvedRefs: new Set() }),
    ).toEqual(['reviewer', 'source-checker']);
    expect(
      reviewersStillPending({
        reviewerRefs: others,
        agents: cfg.agents,
        changedPaths: changed,
        approvedRefs: new Set(['reviewer', 'source-checker']),
      }),
    ).toEqual([]);
    // Unknown diff: every specialist counts (they will run).
    expect(
      reviewersStillPending({
        reviewerRefs: others,
        agents: cfg.agents,
        changedPaths: null,
        approvedRefs: new Set(['reviewer']),
      }),
    ).toEqual(['security-reviewer', 'source-checker']);
  });
});
