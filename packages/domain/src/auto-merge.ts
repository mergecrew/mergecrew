import { matchChangedPaths } from './path-glob.js';
import { computeRiskScore } from './risk-score.js';

/**
 * When mergecrew merges one of its own pull requests (project setting
 * `autoMergePullRequests`). Pure: the orchestrator gathers the inputs
 * from the database and the live pull request and merges on `merge: true`.
 */

/** Paths a merge never lands on its own, on top of the project's sensitive paths. */
export const AUTO_MERGE_DENY_GLOBS: readonly string[] = [
  '.github/**',
  '.gitea/**',
  '.forgejo/**',
  '**/.gitlab-ci.yml',
  '**/.npmrc',
  '**/.yarnrc',
  '**/.yarnrc.yml',
  '**/CODEOWNERS',
  '**/mergecrew.{yml,yaml}',
  '**/.mergecrew.{yml,yaml}',
  '**/.mergecrew/**',
];

/** Branch prefix of every pull request mergecrew opens. */
export const MERGECREW_BRANCH_PREFIX = 'mergecrew/';

export type AutoMergeSkipReason =
  | 'not_open'
  | 'draft'
  | 'base_not_default'
  | 'not_mergecrew_branch'
  | 'not_reviewed'
  | 'run_not_done'
  | 'ci_pending'
  | 'ci_failing'
  | 'ci_none'
  | 'ci_unknown'
  | 'approval_pending'
  | 'approval_rejected'
  | 'risk_unknown'
  | 'risk_over_threshold'
  | 'protected_path';

export type AutoMergeDecision = { merge: true } | { merge: false; reason: AutoMergeSkipReason };

export interface AutoMergeInput {
  pr: {
    state: 'open' | 'closed' | 'merged';
    isDraft: boolean;
    baseBranch: string;
    headBranch: string;
    /** Null when CI couldn't be read. */
    ci: 'passing' | 'failing' | 'pending' | 'none' | null;
  };
  /** Branch mergecrew opens pull requests against (base PR branch or default). */
  baseBranch: string;
  /** The changeset's branch; the pull request's head must be it. */
  changesetBranch: string;
  /** The latest review of the changeset approved it and marked the PR ready. */
  reviewApproved: boolean;
  /** The run that opened the pull request finished successfully (`done`). */
  runDone: boolean;
  /** Approval requests raised for the changeset. */
  approvals: { resolvedAt: Date | string | null; resolution: string | null }[];
  /** Stored risk score (null until the runner scored it). */
  riskScore: number | null;
  threshold: number;
  sensitivePaths: readonly string[];
  /** The pull request's changed files; an empty list checks everything else. */
  files: { path: string; oldPath?: string | null; additions: number; deletions: number }[];
}

export function autoMergeDecision(input: AutoMergeInput): AutoMergeDecision {
  const skip = (reason: AutoMergeSkipReason): AutoMergeDecision => ({ merge: false, reason });
  const { pr } = input;
  if (pr.state !== 'open') return skip('not_open');
  if (pr.isDraft) return skip('draft');
  if (pr.baseBranch !== input.baseBranch) return skip('base_not_default');
  if (
    !pr.headBranch.startsWith(MERGECREW_BRANCH_PREFIX) ||
    pr.headBranch !== input.changesetBranch
  ) {
    return skip('not_mergecrew_branch');
  }
  if (!input.reviewApproved) return skip('not_reviewed');
  if (!input.runDone) return skip('run_not_done');
  if (pr.ci === null) return skip('ci_unknown');
  if (pr.ci === 'pending') return skip('ci_pending');
  if (pr.ci === 'failing') return skip('ci_failing');
  if (pr.ci === 'none') return skip('ci_none');
  if (input.approvals.some((a) => a.resolvedAt == null)) return skip('approval_pending');
  if (input.approvals.some((a) => a.resolution !== 'approve')) return skip('approval_rejected');
  if (input.riskScore == null || !Number.isFinite(input.riskScore)) return skip('risk_unknown');
  // The stored score is from when the PR opened; later pushes can grow it.
  const live =
    input.files.length > 0
      ? computeRiskScore({ files: input.files }, [...input.sensitivePaths]).score
      : 0;
  if (Math.max(input.riskScore, live) > input.threshold) return skip('risk_over_threshold');
  const paths = input.files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
  const deny = [...AUTO_MERGE_DENY_GLOBS, ...input.sensitivePaths];
  if (matchChangedPaths(deny, paths).length > 0) return skip('protected_path');
  return { merge: true };
}
