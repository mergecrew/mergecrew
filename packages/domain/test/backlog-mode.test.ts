/** Backlog mode: when it applies, what a step records, and which filings the sync may queue. */
import { describe, expect, it } from 'vitest';
import {
  BACKLOG_MODE_SKILLS,
  backlogIssuesFromToolCalls,
  backlogModeApplies,
  backlogRunTitle,
  isBacklogModeOutput,
  isQueuedBacklogFiling,
} from '../src/backlog-mode.js';
import { agentKindMayUseSkill, STOCK_SKILL_SIDE_EFFECTS } from '../src/agent-tool-policy.js';

const EMPTY_QUEUE_WITH_TRACKER = {
  queuedTasks: 0,
  runHasTask: false,
  hasRunInstruction: false,
  hasIssueTracker: true,
  maxIssuesPerRun: 5,
  priorChangesets: 3,
};

describe('backlogModeApplies', () => {
  it('empty queue + issue tracker + history: backlog mode', () => {
    expect(backlogModeApplies(EMPTY_QUEUE_WITH_TRACKER)).toBe(true);
  });

  it('no issue tracker: not backlog mode (discovery or the usual input, as before)', () => {
    expect(backlogModeApplies({ ...EMPTY_QUEUE_WITH_TRACKER, hasIssueTracker: false })).toBe(false);
  });

  it('no history: not backlog mode (discovery mode handles a new project)', () => {
    expect(backlogModeApplies({ ...EMPTY_QUEUE_WITH_TRACKER, priorChangesets: 0 })).toBe(false);
  });

  it('a queued task, or one this run already took: the normal path', () => {
    expect(backlogModeApplies({ ...EMPTY_QUEUE_WITH_TRACKER, queuedTasks: 1 })).toBe(false);
    expect(backlogModeApplies({ ...EMPTY_QUEUE_WITH_TRACKER, runHasTask: true })).toBe(false);
  });

  it('a run instruction, or issue filing turned off: not backlog mode', () => {
    expect(backlogModeApplies({ ...EMPTY_QUEUE_WITH_TRACKER, hasRunInstruction: true })).toBe(
      false,
    );
    expect(backlogModeApplies({ ...EMPTY_QUEUE_WITH_TRACKER, maxIssuesPerRun: 0 })).toBe(false);
  });
});

describe('backlog-mode skills', () => {
  it('are skills a Planner / PM would not get from its kind alone', () => {
    expect(BACKLOG_MODE_SKILLS).toContain('tracker.create_issue');
    for (const kind of ['Planner', 'PM']) {
      expect(
        agentKindMayUseSkill(kind, {
          name: 'tracker.create_issue',
          sideEffectClass: STOCK_SKILL_SIDE_EFFECTS['tracker.create_issue']!,
        }),
      ).toBe(false);
    }
  });
});

describe('backlog-mode output', () => {
  it('lists the issues from recorded create_issue results', () => {
    const issues = backlogIssuesFromToolCalls([
      {
        output: {
          id: '41',
          title: 'Add CSV export',
          url: 'https://github.com/acme/shop/issues/41',
        },
        brief: 'created 41',
      },
      { id: '42', title: 'Bare output', url: '' },
      { output: null },
      'not an object',
    ]);
    expect(issues).toEqual([
      { id: '41', title: 'Add CSV export', url: 'https://github.com/acme/shop/issues/41' },
      { id: '42', title: 'Bare output', url: null },
    ]);
  });

  it('is recognised by mode, and titles the run', () => {
    expect(isBacklogModeOutput({ mode: 'backlog', issues: [] })).toBe(true);
    expect(isBacklogModeOutput({ mode: 'discovery' })).toBe(false);
    expect(isBacklogModeOutput(null)).toBe(false);
    expect(backlogRunTitle(1)).toBe('Wrote 1 backlog issue');
    expect(backlogRunTitle(3)).toBe('Wrote 3 backlog issues');
    expect(backlogRunTitle(0)).toMatch(/no new issues/);
  });
});

describe('isQueuedBacklogFiling', () => {
  const want = { repoFullName: 'Acme/Shop', number: 41, approvalLabel: 'mergecrew:ready' };
  const recorded = (over: Record<string, unknown> = {}) => ({
    output: {
      id: '41',
      url: 'https://github.com/acme/shop/issues/41',
      labels: ['mergecrew:proposed', 'Mergecrew:Ready'],
      ...over,
    },
    brief: 'created 41',
  });

  it('matches the filing of that issue on that repo with the approval label', () => {
    expect(isQueuedBacklogFiling(recorded(), want)).toBe(true);
  });

  it('refuses another issue, another repo, or a filing without the approval label', () => {
    expect(isQueuedBacklogFiling(recorded({ id: '40' }), want)).toBe(false);
    expect(
      isQueuedBacklogFiling(recorded({ url: 'https://github.com/other/shop/issues/41' }), want),
    ).toBe(false);
    expect(isQueuedBacklogFiling(recorded({ labels: ['mergecrew:proposed'] }), want)).toBe(false);
    expect(isQueuedBacklogFiling(null, want)).toBe(false);
  });
});
