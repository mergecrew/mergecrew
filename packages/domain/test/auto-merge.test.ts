import { describe, expect, it } from 'vitest';
import { autoMergeDecision, type AutoMergeInput } from '../src/auto-merge.js';

function input(
  over: Partial<AutoMergeInput> = {},
  pr: Partial<AutoMergeInput['pr']> = {},
): AutoMergeInput {
  return {
    pr: {
      state: 'open',
      isDraft: false,
      baseBranch: 'main',
      headBranch: 'mergecrew/run-1',
      ci: 'passing',
      ...pr,
    },
    baseBranch: 'main',
    changesetBranch: 'mergecrew/run-1',
    reviewApproved: true,
    runDone: true,
    approvals: [],
    riskScore: 12,
    threshold: 50,
    sensitivePaths: ['**/auth/**'],
    files: [{ path: 'src/app.ts', additions: 10, deletions: 2 }],
    ...over,
  };
}

const skip = (reason: string) => ({ merge: false, reason });

describe('autoMergeDecision', () => {
  it('merges an approved, green, low-risk pull request', () => {
    expect(autoMergeDecision(input())).toEqual({ merge: true });
  });

  it('merges at exactly the threshold', () => {
    expect(autoMergeDecision(input({ riskScore: 50, files: [] }))).toEqual({ merge: true });
  });

  it('skips a closed or merged pull request', () => {
    expect(autoMergeDecision(input({}, { state: 'closed' }))).toEqual(skip('not_open'));
    expect(autoMergeDecision(input({}, { state: 'merged' }))).toEqual(skip('not_open'));
  });

  it('skips a draft', () => {
    expect(autoMergeDecision(input({}, { isDraft: true }))).toEqual(skip('draft'));
  });

  it('skips a pull request into another branch', () => {
    expect(autoMergeDecision(input({}, { baseBranch: 'release' }))).toEqual(
      skip('base_not_default'),
    );
  });

  it('skips a head branch that is not the changeset’s mergecrew branch', () => {
    expect(
      autoMergeDecision(input({ changesetBranch: 'feature/x' }, { headBranch: 'feature/x' })),
    ).toEqual(skip('not_mergecrew_branch'));
    expect(autoMergeDecision(input({}, { headBranch: 'mergecrew/run-2' }))).toEqual(
      skip('not_mergecrew_branch'),
    );
  });

  it('skips until the reviewer approved', () => {
    expect(autoMergeDecision(input({ reviewApproved: false }))).toEqual(skip('not_reviewed'));
  });

  it('skips until the run finished successfully', () => {
    expect(autoMergeDecision(input({ runDone: false }))).toEqual(skip('run_not_done'));
  });

  it('skips on any CI state but passing', () => {
    expect(autoMergeDecision(input({}, { ci: 'pending' }))).toEqual(skip('ci_pending'));
    expect(autoMergeDecision(input({}, { ci: 'failing' }))).toEqual(skip('ci_failing'));
    expect(autoMergeDecision(input({}, { ci: 'none' }))).toEqual(skip('ci_none'));
    expect(autoMergeDecision(input({}, { ci: null }))).toEqual(skip('ci_unknown'));
  });

  it('skips while an approval request is pending, or after one was rejected', () => {
    expect(
      autoMergeDecision(input({ approvals: [{ resolvedAt: null, resolution: null }] })),
    ).toEqual(skip('approval_pending'));
    expect(
      autoMergeDecision(input({ approvals: [{ resolvedAt: new Date(), resolution: 'reject' }] })),
    ).toEqual(skip('approval_rejected'));
    expect(
      autoMergeDecision(input({ approvals: [{ resolvedAt: new Date(), resolution: 'approve' }] })),
    ).toEqual({ merge: true });
  });

  it('skips an unscored changeset', () => {
    expect(autoMergeDecision(input({ riskScore: null }))).toEqual(skip('risk_unknown'));
  });

  it('skips a score over the threshold', () => {
    expect(autoMergeDecision(input({ riskScore: 51 }))).toEqual(skip('risk_over_threshold'));
  });

  it('uses the live diff when it scores higher than the stored score', () => {
    const big = [{ path: 'src/a.ts', additions: 600, deletions: 0 }];
    expect(autoMergeDecision(input({ riskScore: 5, files: big }))).toEqual(
      skip('risk_over_threshold'),
    );
  });

  it('skips built-in protected paths', () => {
    for (const path of [
      '.github/workflows/ci.yml',
      '.gitea/workflows/ci.yml',
      '.gitlab-ci.yml',
      '.npmrc',
      'packages/a/.npmrc',
      '.yarnrc',
      '.yarnrc.yml',
      'mergecrew.yaml',
    ]) {
      expect(
        autoMergeDecision(input({ files: [{ path, additions: 1, deletions: 0 }] })),
        path,
      ).toEqual(skip('protected_path'));
    }
  });

  it('skips the project’s sensitive paths', () => {
    expect(
      autoMergeDecision(
        input({ files: [{ path: 'src/auth/login.ts', additions: 1, deletions: 0 }] }),
      ),
    ).toEqual(skip('protected_path'));
  });

  it('checks the old path of a rename', () => {
    expect(
      autoMergeDecision(
        input({
          files: [
            { path: 'ci/old.yml', oldPath: '.github/workflows/ci.yml', additions: 0, deletions: 0 },
          ],
        }),
      ),
    ).toEqual(skip('protected_path'));
  });
});
