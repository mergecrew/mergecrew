import { describe, expect, it } from 'vitest';
import {
  MAX_CONTINUATIONS,
  UNFINISHED_APPROVAL_REASON,
  agentWritesCode,
  continuationInput,
  continuationInstruction,
  finishedPrTitle,
  parseUnfinishedDetails,
  planUnfinishedNext,
  summarizeDiff,
  trimNotes,
  unfinishedCommitMessage,
  unfinishedHandBackText,
  unfinishedPrTitle,
  unfinishedStopOf,
  type UnfinishedDetails,
} from '../src/unfinished-work.js';
import { autoMergeDecision, type AutoMergeInput } from '../src/auto-merge.js';
import { isPlanGapOutput } from '../src/plan-gap.js';

const details: UnfinishedDetails = {
  intentId: 'task-1',
  branch: 'mergecrew/run-a',
  saves: 1,
  stop: 'turn_limit',
  agentKind: 'Coder',
  runId: 'run-a',
  stepId: 'step-a',
  summary: '2 files changed (+10 -1): a.ts (+8 -1), b.ts (+2 -0).',
  notes: 'Wired the parser; the CLI flag is left.',
  prNumber: 42,
  prUrl: 'https://github.com/o/r/pull/42',
  resumedRunId: null,
};

describe('unfinishedStopOf', () => {
  it('recognizes running out of turns, tool calls or budget', () => {
    expect(unfinishedStopOf({ kind: 'failed', reason: 'step_iteration_budget_exhausted' })).toBe(
      'turn_limit',
    );
    expect(unfinishedStopOf({ kind: 'failed', reason: 'tool_call_budget_exhausted' })).toBe(
      'tool_call_limit',
    );
    expect(unfinishedStopOf({ kind: 'budget_exhausted', reason: 'usd' })).toBe('budget');
  });

  it('ignores every other outcome', () => {
    expect(unfinishedStopOf({ kind: 'completed' })).toBeNull();
    expect(unfinishedStopOf({ kind: 'failed', reason: 'no provider available' })).toBeNull();
    expect(unfinishedStopOf({ kind: 'cancelled' })).toBeNull();
    expect(unfinishedStopOf({ kind: 'gated_reject', reason: 'x' })).toBeNull();
  });
});

describe('agentWritesCode', () => {
  it('is true for unrestricted kinds bound to a write or commit skill', () => {
    expect(agentWritesCode('Coder', ['repo.read_file', 'repo.edit_file'])).toBe(true);
    expect(agentWritesCode('BackendEngineer', [{ name: 'repo.git.commit' }])).toBe(true);
  });

  it('is false for read-only kinds and agents that cannot write', () => {
    expect(agentWritesCode('Planner', ['repo.write_file', 'repo.git.commit'])).toBe(false);
    expect(agentWritesCode('Reviewer', ['repo.edit_file'])).toBe(false);
    expect(agentWritesCode('SRE', ['deploy.dev', 'repo.read_file'])).toBe(false);
  });
});

describe('titles and commit message', () => {
  it('names the WIP commit after how the step stopped', () => {
    expect(unfinishedCommitMessage('turn_limit')).toBe('WIP: unfinished (turn limit reached)');
    expect(unfinishedCommitMessage('budget')).toBe('WIP: unfinished (budget reached)');
  });

  it('prefixes the PR title once and takes the prefix off when finished', () => {
    expect(unfinishedPrTitle('Add CSV export')).toBe('Unfinished: Add CSV export');
    expect(unfinishedPrTitle('Unfinished: Add CSV export')).toBe('Unfinished: Add CSV export');
    expect(unfinishedPrTitle('  ')).toBe('Unfinished: Work in progress');
    expect(finishedPrTitle('Unfinished: Add CSV export')).toBe('Add CSV export');
    expect(finishedPrTitle('Add CSV export')).toBe('Add CSV export');
  });
});

describe('planUnfinishedNext', () => {
  it(`queues the task again up to ${MAX_CONTINUATIONS} continuations`, () => {
    expect(MAX_CONTINUATIONS).toBe(2);
    expect(planUnfinishedNext(1, true)).toEqual({ kind: 'continue', continuation: 1 });
    expect(planUnfinishedNext(2, true)).toEqual({ kind: 'continue', continuation: 2 });
  });

  it('hands the task back to the owner after the cap', () => {
    expect(planUnfinishedNext(3, true)).toEqual({ kind: 'hand_back' });
    expect(planUnfinishedNext(1, true, 0)).toEqual({ kind: 'hand_back' });
  });

  it('does nothing for a run without a task', () => {
    expect(planUnfinishedNext(1, false)).toEqual({ kind: 'none' });
  });
});

describe('parseUnfinishedDetails', () => {
  it('reads back what was stored', () => {
    expect(parseUnfinishedDetails(JSON.parse(JSON.stringify(details)))).toEqual(details);
  });

  it('refuses anything without a branch and fills safe defaults', () => {
    expect(parseUnfinishedDetails(null)).toBeNull();
    expect(parseUnfinishedDetails({ score: 3 })).toBeNull();
    expect(parseUnfinishedDetails({ branch: 'mergecrew/x', saves: -2 })).toMatchObject({
      branch: 'mergecrew/x',
      saves: 1,
      stop: 'turn_limit',
      intentId: null,
      prNumber: null,
    });
  });
});

describe('continuation input', () => {
  it('carries the branch, the diff so far and the previous notes', () => {
    expect(continuationInput(details)).toEqual({
      branch: 'mergecrew/run-a',
      attempt: 1,
      maxContinuations: MAX_CONTINUATIONS,
      previousRunId: 'run-a',
      diffSoFar: details.summary,
      previousNotes: details.notes,
      pullRequest: details.prUrl,
    });
  });

  it('tells the agent to continue on the branch, not start over', () => {
    const text = continuationInstruction(details);
    expect(text).toContain('`mergecrew/run-a`');
    expect(text).toContain('Continue from there');
    expect(text).toContain('Do not start over');
  });
});

describe('summarizeDiff', () => {
  it('sums the files and lists the first ones', () => {
    expect(
      summarizeDiff([
        { path: 'a.ts', additions: 8, deletions: 1 },
        { path: 'b.ts', additions: 2, deletions: 0 },
      ]),
    ).toBe('2 files changed (+10 -1): a.ts (+8 -1), b.ts (+2 -0).');
    expect(summarizeDiff([])).toBe('No changes against the base branch.');
    const many = Array.from({ length: 5 }, (_, i) => ({
      path: `f${i}`,
      additions: 1,
      deletions: 0,
    }));
    expect(summarizeDiff(many, 2)).toBe(
      '5 files changed (+5 -0): f0 (+1 -0), f1 (+1 -0), and 3 more.',
    );
  });
});

describe('trimNotes', () => {
  it('keeps short notes and cuts long ones at a line', () => {
    expect(trimNotes('  done  ')).toBe('done');
    const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const t = trimNotes(long, 100);
    expect(t.length).toBeLessThanOrEqual(102);
    expect(t.endsWith('\n…')).toBe(true);
  });
});

describe('unfinishedHandBackText', () => {
  it('is a PLAN_GAP answer that suggests splitting the task', () => {
    const text = unfinishedHandBackText({ saves: 3, agentKind: 'Coder', prNumber: 42 });
    expect(isPlanGapOutput(text)).toBe(true);
    expect(text).toContain('3 runs in a row');
    expect(text).toContain('draft pull request #42');
    expect(text).toContain('split it into smaller tasks');
  });
});

describe('auto-merge and unfinished work', () => {
  const base: AutoMergeInput = {
    pr: {
      state: 'open',
      isDraft: false,
      baseBranch: 'main',
      headBranch: 'mergecrew/run-a',
      ci: 'passing',
    },
    baseBranch: 'main',
    changesetBranch: 'mergecrew/run-a',
    reviewApproved: true,
    runDone: true,
    approvals: [],
    riskScore: 1,
    threshold: 50,
    sensitivePaths: [],
    files: [],
  };
  const unfinishedHold = { resolvedAt: null, resolution: null, reason: UNFINISHED_APPROVAL_REASON };

  it('never merges the unfinished draft', () => {
    expect(
      autoMergeDecision({
        ...base,
        pr: { ...base.pr, isDraft: true },
        approvals: [unfinishedHold],
      }),
    ).toEqual({ merge: false, reason: 'draft' });
  });

  it('never merges it even once a review marked it ready, while the hold is open', () => {
    expect(autoMergeDecision({ ...base, approvals: [unfinishedHold] })).toEqual({
      merge: false,
      reason: 'approval_pending',
    });
  });

  it('merges as usual once a later run finished the work and the hold came off', () => {
    expect(
      autoMergeDecision({
        ...base,
        approvals: [{ resolvedAt: new Date(), resolution: 'approve' }],
      }),
    ).toEqual({ merge: true });
  });
});
