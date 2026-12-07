import { describe, expect, it } from 'vitest';
import {
  BRANCH_UPDATE_MAX_ATTEMPTS,
  branchUpdateDecision,
  branchUpdateHandsBack,
  branchUpdateModeOf,
  branchUpdateOf,
  branchUpdateOutcomeOf,
  branchUpdatePushGate,
  branchUpdateResultOf,
  branchUpdateReviewChain,
  isMergecrewCommitAuthor,
  nextBranchUpdateStep,
  type BranchUpdateInput,
} from '../src/branch-update.js';
import { MergecrewConfig } from '../src/lifecycle.js';

const BOT = 'mergecrew@org-1.mergecrew.dev';

function input(
  over: Partial<BranchUpdateInput> = {},
  pr: Partial<BranchUpdateInput['pr']> = {},
): BranchUpdateInput {
  return {
    mode: 'conflicting',
    pr: {
      state: 'open',
      isDraft: false,
      baseBranch: 'main',
      headBranch: 'mergecrew/run-1',
      headSha: 'aaa111',
      mergeable: 'conflicting',
      behind: null,
      headAuthorEmail: BOT,
      ...pr,
    },
    baseBranch: 'main',
    changesetBranch: 'mergecrew/run-1',
    runDone: true,
    reviewApproved: true,
    attempts: [],
    ...over,
  };
}

describe('branchUpdateDecision', () => {
  it('updates an approved mergecrew PR that conflicts with its base', () => {
    expect(branchUpdateDecision(input())).toEqual({ update: true, why: 'conflicting', attempt: 1 });
  });

  it('leaves a PR that merges cleanly (or GitHub has not worked out yet) alone', () => {
    expect(branchUpdateDecision(input({}, { mergeable: 'mergeable' }))).toEqual({
      update: false,
      reason: 'up_to_date',
    });
    expect(branchUpdateDecision(input({}, { mergeable: 'unknown' }))).toEqual({
      update: false,
      reason: 'up_to_date',
    });
    expect(branchUpdateDecision(input({}, { mergeable: null }))).toEqual({
      update: false,
      reason: 'up_to_date',
    });
  });

  it('only updates a PR that is merely behind in `behind` mode', () => {
    const behind = { mergeable: 'mergeable' as const, behind: true };
    expect(branchUpdateDecision(input({}, behind))).toEqual({
      update: false,
      reason: 'up_to_date',
    });
    expect(branchUpdateDecision(input({ mode: 'behind' }, behind))).toEqual({
      update: true,
      why: 'behind',
      attempt: 1,
    });
    expect(branchUpdateDecision(input({ mode: 'off' }))).toEqual({ update: false, reason: 'off' });
  });

  describe('CI failed after the base moved', () => {
    // Mergeable (no textual conflict) but CI on the merge with the base failed.
    const failing = {
      mergeable: 'mergeable' as const,
      ci: 'failing' as const,
      behindBase: true,
      baseSha: 'base-2',
    };

    it('updates an approved PR whose CI failed and whose head is behind its base', () => {
      expect(branchUpdateDecision(input({}, failing))).toEqual({
        update: true,
        why: 'behind_failing',
        attempt: 1,
      });
    });

    it('leaves a failing PR that has the whole base alone: that failure is its own', () => {
      expect(branchUpdateDecision(input({}, { ...failing, behindBase: false }))).toEqual({
        update: false,
        reason: 'up_to_date',
      });
    });

    it('does nothing until the base was compared (behindBase unknown)', () => {
      expect(
        branchUpdateDecision(input({}, { ...failing, behindBase: null, baseSha: null })),
      ).toEqual({ update: false, reason: 'up_to_date' });
      // Behind but the base tip wasn't read: no (head, base) pair to record.
      expect(branchUpdateDecision(input({}, { ...failing, baseSha: null }))).toMatchObject({
        update: false,
      });
    });

    it('leaves a green or pending PR that is behind alone, unless in `behind` mode', () => {
      for (const ci of ['passing', 'pending', 'none', null] as const) {
        expect(branchUpdateDecision(input({}, { ...failing, ci }))).toEqual({
          update: false,
          reason: 'up_to_date',
        });
      }
      expect(
        branchUpdateDecision(
          input({ mode: 'behind' }, { ...failing, ci: 'passing', behind: true }),
        ),
      ).toEqual({ update: true, why: 'behind', attempt: 1 });
      // `behind` mode also covers failing-and-behind.
      expect(branchUpdateDecision(input({ mode: 'behind' }, failing))).toMatchObject({
        update: true,
        why: 'behind_failing',
      });
    });

    it('is off with the rest', () => {
      expect(branchUpdateDecision(input({ mode: 'off' }, failing))).toEqual({
        update: false,
        reason: 'off',
      });
    });

    it('a conflicting PR is updated as conflicting, whatever its CI says', () => {
      expect(
        branchUpdateDecision(input({}, { ...failing, mergeable: 'conflicting' })),
      ).toMatchObject({ update: true, why: 'conflicting' });
    });

    it('tries once per (head, base): the next attempt waits for the base to move', () => {
      const tried = {
        previousHeadSha: 'aaa111',
        baseSha: 'base-2',
        status: 'done',
        handedBack: false,
      };
      expect(branchUpdateDecision(input({ attempts: [tried] }, failing))).toEqual({
        update: false,
        reason: 'tried_on_base',
      });
      // The base moved again: a new pair.
      expect(
        branchUpdateDecision(input({ attempts: [tried] }, { ...failing, baseSha: 'base-3' })),
      ).toEqual({ update: true, why: 'behind_failing', attempt: 2 });
      // Same base, another head (the update was pushed): a new pair too.
      expect(
        branchUpdateDecision(input({ attempts: [{ ...tried, previousHeadSha: 'old' }] }, failing)),
      ).toMatchObject({ update: true, attempt: 1 });
    });

    it('keeps the other guards: attempts cap, in flight, handed back, person pushed', () => {
      const failed = (baseSha: string) => ({
        previousHeadSha: 'aaa111',
        baseSha,
        status: 'failed',
        handedBack: false,
      });
      expect(
        branchUpdateDecision(
          input({ attempts: [failed('b1'), failed('b2'), failed('b3')] }, failing),
        ),
      ).toEqual({ update: false, reason: 'attempts_exhausted' });
      expect(
        branchUpdateDecision(
          input({ attempts: [{ ...failed('b1'), status: 'running' }] }, failing),
        ),
      ).toEqual({ update: false, reason: 'in_flight' });
      expect(
        branchUpdateDecision(input({ attempts: [{ ...failed('b1'), handedBack: true }] }, failing)),
      ).toEqual({ update: false, reason: 'handed_back' });
      expect(
        branchUpdateDecision(input({}, { ...failing, headAuthorEmail: 'dev@example.com' })),
      ).toEqual({ update: false, reason: 'person_pushed' });
      expect(branchUpdateDecision(input({ reviewApproved: false }, failing))).toEqual({
        update: false,
        reason: 'not_reviewed',
      });
      expect(branchUpdateDecision(input({}, { ...failing, headBranch: 'feature/x' }))).toEqual({
        update: false,
        reason: 'not_mergecrew_branch',
      });
    });
  });

  it('skips a branch a person pushed to', () => {
    expect(branchUpdateDecision(input({}, { headAuthorEmail: 'dev@example.com' }))).toEqual({
      update: false,
      reason: 'person_pushed',
    });
    expect(branchUpdateDecision(input({}, { headAuthorEmail: null }))).toEqual({
      update: false,
      reason: 'person_pushed',
    });
  });

  it('runs one update per changeset at a time', () => {
    const attempts = [{ previousHeadSha: 'old', status: 'running', handedBack: false }];
    expect(branchUpdateDecision(input({ attempts }))).toEqual({
      update: false,
      reason: 'in_flight',
    });
  });

  it('gives up after the attempts on the same head, and counts them per head', () => {
    const failed = { previousHeadSha: 'aaa111', status: 'failed', handedBack: false };
    expect(branchUpdateDecision(input({ attempts: [failed, failed] }))).toEqual({
      update: true,
      why: 'conflicting',
      attempt: 3,
    });
    expect(
      branchUpdateDecision(input({ attempts: Array(BRANCH_UPDATE_MAX_ATTEMPTS).fill(failed) })),
    ).toEqual({
      update: false,
      reason: 'attempts_exhausted',
    });
    // Attempts on an earlier head (the update was pushed since) don't count.
    const older = { ...failed, previousHeadSha: 'zzz999', status: 'done' };
    expect(branchUpdateDecision(input({ attempts: [older, older, older] }))).toMatchObject({
      update: true,
      attempt: 1,
    });
  });

  it('never retries a head that was handed back to its owner', () => {
    const back = { previousHeadSha: 'aaa111', status: 'done', handedBack: true };
    expect(branchUpdateDecision(input({ attempts: [back] }))).toEqual({
      update: false,
      reason: 'handed_back',
    });
  });

  it('only touches open, approved mergecrew PRs of finished runs', () => {
    expect(branchUpdateDecision(input({}, { state: 'closed' }))).toMatchObject({
      reason: 'not_open',
    });
    expect(branchUpdateDecision(input({}, { isDraft: true }))).toMatchObject({ reason: 'draft' });
    expect(branchUpdateDecision(input({}, { baseBranch: 'dev' }))).toMatchObject({
      reason: 'base_not_default',
    });
    expect(branchUpdateDecision(input({}, { headBranch: 'feature/x' }))).toMatchObject({
      reason: 'not_mergecrew_branch',
    });
    expect(branchUpdateDecision(input({ runDone: false }))).toMatchObject({
      reason: 'run_not_done',
    });
    expect(branchUpdateDecision(input({ reviewApproved: false }))).toMatchObject({
      reason: 'not_reviewed',
    });
    expect(branchUpdateDecision(input({}, { headSha: null }))).toMatchObject({ reason: 'no_head' });
  });
});

describe('isMergecrewCommitAuthor', () => {
  it('knows mergecrew identities', () => {
    expect(isMergecrewCommitAuthor('mergecrew@1234.mergecrew.dev')).toBe(true);
    expect(isMergecrewCommitAuthor('bot@mergecrew.dev')).toBe(true);
    expect(isMergecrewCommitAuthor('someone@example.com')).toBe(false);
    expect(isMergecrewCommitAuthor('x@mergecrew.dev.example.com')).toBe(false);
    expect(isMergecrewCommitAuthor(undefined)).toBe(false);
  });
});

describe('branchUpdatePushGate', () => {
  const ok = {
    coderOutput: 'Resolved the conflicts and re-pinned the hashes.',
    mergeInProgress: false,
    unmergedPaths: [],
    baseMerged: true,
    headChanged: true,
    checks: [{ skill: 'build.run_unit_tests', failed: false }],
  };

  it('pushes a finished merge whose checks passed', () => {
    expect(branchUpdatePushGate(ok)).toEqual({ push: true });
  });

  it('never pushes a PLAN_GAP', () => {
    expect(
      branchUpdatePushGate({ ...ok, coderOutput: 'PLAN_GAP: both sides rename the same function' }),
    ).toEqual({
      push: false,
      reason: 'plan_gap',
      text: 'PLAN_GAP: both sides rename the same function',
    });
  });

  it('refuses an unfinished merge', () => {
    expect(branchUpdatePushGate({ ...ok, mergeInProgress: true })).toMatchObject({
      reason: 'merge_incomplete',
    });
    expect(branchUpdatePushGate({ ...ok, unmergedPaths: ['a.ts'] })).toMatchObject({
      reason: 'merge_incomplete',
    });
    expect(branchUpdatePushGate({ ...ok, baseMerged: false })).toMatchObject({
      reason: 'merge_incomplete',
    });
    expect(branchUpdatePushGate({ ...ok, headChanged: false })).toMatchObject({
      reason: 'nothing_to_push',
    });
  });

  it('pushes only when the checks ran and the last run of each passed', () => {
    expect(branchUpdatePushGate({ ...ok, checks: [] })).toMatchObject({ reason: 'checks_not_run' });
    expect(
      branchUpdatePushGate({ ...ok, checks: [{ skill: 'repo.read_file', failed: false }] }),
    ).toMatchObject({ reason: 'checks_not_run' });
    expect(
      branchUpdatePushGate({
        ...ok,
        checks: [
          { skill: 'build.run_unit_tests', failed: true },
          { skill: 'build.run_typecheck', failed: false },
        ],
      }),
    ).toMatchObject({ reason: 'checks_failed' });
    // Red, fixed, green: the last run counts.
    expect(
      branchUpdatePushGate({
        ...ok,
        checks: [
          { skill: 'build.run_unit_tests', failed: true },
          { skill: 'build.run_unit_tests', failed: false },
        ],
      }),
    ).toEqual({ push: true });
  });
});

describe('routing a branch update run', () => {
  const chain = branchUpdateReviewChain({
    workflowReviewers: ['reviewer', 'security'],
    graphReviewers: ['reviewer'],
  });

  it('reviews with the same chain as a normal round', () => {
    expect(chain).toEqual(['reviewer', 'security']);
    expect(
      branchUpdateReviewChain({
        workflowReviewers: ['qa_reviewer', 'security'],
        graphReviewers: [],
      }),
    ).toEqual(['qa_reviewer', 'security']);
    expect(
      branchUpdateReviewChain({ workflowReviewers: [], graphReviewers: [], fallback: 'reviewer' }),
    ).toEqual(['reviewer']);
  });

  const next = (kind: string, ref: string, output: unknown, coderRounds = 1) =>
    nextBranchUpdateStep({
      step: { kind, ref, output },
      coderRef: 'coder',
      chain,
      coderRounds,
      loopCap: 3,
    });

  it('re-reviews the pushed head, one reviewer after another', () => {
    expect(next('Coder', 'coder', { branchUpdate: { pushed: true, headSha: 'bbb' } })).toEqual({
      kind: 'dispatch',
      ref: 'reviewer',
    });
    expect(next('Reviewer', 'reviewer', { verdict: 'approve' })).toEqual({
      kind: 'dispatch',
      ref: 'security',
    });
    expect(next('Reviewer', 'security', { verdict: 'approve' })).toEqual({
      kind: 'end',
      reason: null,
    });
  });

  it('ends without review when nothing was pushed', () => {
    expect(
      next('Coder', 'coder', { branchUpdate: { pushed: false, reason: 'checks_failed' } }),
    ).toEqual({
      kind: 'end',
      reason: 'checks_failed',
    });
    expect(next('Coder', 'coder', 'PLAN_GAP: cannot tell which value is right')).toEqual({
      kind: 'end',
      reason: 'plan_gap',
    });
  });

  it('loops back to the Coder on requested changes, up to the cap', () => {
    expect(next('Reviewer', 'reviewer', { verdict: 'request_changes' }, 1)).toEqual({
      kind: 'dispatch',
      ref: 'coder',
    });
    expect(next('Reviewer', 'security', { verdict: 'request_changes' }, 3)).toEqual({
      kind: 'end',
      reason: 'review_not_approved',
    });
  });
});

describe('branchUpdateHandsBack', () => {
  it('hands back at once on PLAN_GAP or a failed review, else after the attempts', () => {
    expect(branchUpdateHandsBack(null, 3)).toBe(false);
    expect(branchUpdateHandsBack('plan_gap', 1)).toBe(true);
    expect(branchUpdateHandsBack('review_not_approved', 1)).toBe(true);
    expect(branchUpdateHandsBack('checks_failed', 1)).toBe(false);
    expect(branchUpdateHandsBack('checks_failed', BRANCH_UPDATE_MAX_ATTEMPTS)).toBe(true);
    expect(branchUpdateHandsBack('head_moved', 9)).toBe(false);
  });

  it('hands a failing-CI update back on its first failure: it is not retried on the same base', () => {
    const max = BRANCH_UPDATE_MAX_ATTEMPTS;
    expect(branchUpdateHandsBack('checks_failed', 1, max, 'behind_failing')).toBe(true);
    expect(branchUpdateHandsBack('step_failed', 1, max, 'behind_failing')).toBe(true);
    expect(branchUpdateHandsBack('head_moved', 1, max, 'behind_failing')).toBe(false);
    expect(branchUpdateHandsBack(null, 1, max, 'behind_failing')).toBe(false);
    expect(branchUpdateHandsBack('checks_failed', 1, max, 'conflicting')).toBe(false);
  });
});

describe('stored shapes', () => {
  const request = {
    changesetId: 'cs-1',
    sourceRunId: 'run-1',
    prNumber: 12,
    prUrl: 'https://github.com/acme/widgets/pull/12',
    branch: 'mergecrew/run-1',
    baseBranch: 'main',
    previousHeadSha: 'aaa111',
    workflowId: 'daily',
    attempt: 2,
    why: 'conflicting',
  };

  it('reads the request from run metadata and refuses anything off', () => {
    expect(branchUpdateOf({ branchUpdate: request })).toEqual({
      ...request,
      baseSha: null,
      failingChecks: [],
    });
    expect(
      branchUpdateOf({
        branchUpdate: {
          ...request,
          why: 'behind_failing',
          baseSha: 'bbb222',
          failingChecks: ['ci / test', 7, 'x'.repeat(300)],
        },
      }),
    ).toMatchObject({
      why: 'behind_failing',
      baseSha: 'bbb222',
      failingChecks: ['ci / test', 'x'.repeat(200)],
    });
    expect(branchUpdateOf({ branchUpdate: { ...request, why: 'whatever' } })?.why).toBe(
      'conflicting',
    );
    expect(branchUpdateOf({})).toBeNull();
    expect(branchUpdateOf({ branchUpdate: { ...request, branch: 'main' } })).toBeNull();
    expect(branchUpdateOf({ branchUpdate: { ...request, prNumber: '12' } })).toBeNull();
  });

  it('reads the outcome and the step result', () => {
    expect(branchUpdateOutcomeOf({ branchUpdate: request })).toBeNull();
    expect(
      branchUpdateOutcomeOf({
        branchUpdate: { ...request, outcome: { pushed: true, headSha: 'bbb', handedBack: false } },
      }),
    ).toEqual({ pushed: true, headSha: 'bbb', gaveUpReason: null, handedBack: false });
    expect(
      branchUpdateResultOf({
        branchUpdate: { pushed: false, reason: 'checks_failed', conflicted: ['a.ts', 3] },
      }),
    ).toEqual({
      pushed: false,
      reason: 'checks_failed',
      headSha: null,
      previousHeadSha: null,
      conflicted: ['a.ts'],
      text: null,
    });
    expect(branchUpdateResultOf('done')).toBeNull();
  });

  it('reads the mode from mergecrew.yaml, defaulting to conflicting', () => {
    expect(branchUpdateModeOf({})).toBe('conflicting');
    expect(branchUpdateModeOf({ autoMerge: { updateBranches: 'behind' } })).toBe('behind');
    expect(branchUpdateModeOf({ autoMerge: { updateBranches: 'sometimes' } })).toBe('conflicting');
  });

  it('accepts autoMerge.updateBranches in mergecrew.yaml', () => {
    const base = { version: 1, lifecycle: { workflows: [{ id: 'daily', agents: [] }] } };
    expect(
      MergecrewConfig.safeParse({ ...base, autoMerge: { updateBranches: 'off' } }).success,
    ).toBe(true);
    expect(
      MergecrewConfig.safeParse({ ...base, autoMerge: { updateBranches: 'always' } }).success,
    ).toBe(false);
  });
});
