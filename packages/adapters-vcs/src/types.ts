export interface ConnectedRepoRef {
  installationId: string;
  repoId?: string;
  repoFullName: string;
  defaultBranch: string;
}

/**
 * Down-scoping for minted installation tokens. GitHub tokens are limited
 * to the connected repository and to the permissions the operation
 * needs; adapters with static tokens (GitLab / Gitea) ignore it.
 */
export interface InstallationTokenScope {
  /** Numeric provider repository id (preferred). */
  repoId?: string;
  /** `owner/name`; used when `repoId` is unknown. */
  repoFullName?: string;
  /** e.g. `{ contents: 'read' }`. */
  permissions?: Record<string, 'read' | 'write'>;
}

export interface CommitOpts {
  message: string;
  authorName: string;
  authorEmail: string;
  signoff?: boolean;
  /**
   * Called with the actually-staged paths (after `git add -A`) before
   * the commit is created; throw to refuse. The commit contains exactly
   * the index the guard inspected.
   */
  guardStagedPaths?: (paths: string[]) => void | Promise<void>;
}

export interface PushOpts {
  /** Branches that must never be pushed (base / default / release). */
  protectedBranches?: readonly string[];
  /**
   * Allow branch names outside the `mergecrew/` namespace. Only for
   * supervisor flows whose branch names are generated in code.
   */
  allowAnyBranchPrefix?: boolean;
}

export interface PushPatchOpts {
  /** Branch the patch was made against; the new branch starts at its tip. */
  baseBranch: string;
  /** `mergecrew/…` branch to create and push. */
  branch: string;
  /** A whole `git diff --binary` patch. */
  patch: string;
  message: string;
  authorName: string;
  authorEmail: string;
  /** Sees the committed workspace before the push; throw to stop it. */
  beforePush?: (workspace: string) => void | Promise<void>;
}

export interface PushPatchResult {
  /** The branch head on the remote. */
  sha: string;
  /**
   * The branch was already on the remote with the same change (an earlier
   * attempt pushed it), so nothing was pushed this time.
   */
  alreadyOnRemote: boolean;
}

export interface PullRequestOpts {
  head: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface PullRequest {
  number: number;
  url: string;
  branch: string;
  state: 'open' | 'closed' | 'merged';
}

/** A PR's state on the host. `draft` is an open PR marked as a draft. */
export type PullRequestState = 'open' | 'draft' | 'closed' | 'merged';

export interface MergeOpts {
  method: 'merge' | 'squash' | 'rebase';
  commitTitle?: string;
  commitMessage?: string;
  /** Head SHA the merge expects; the host refuses when the head moved. */
  sha?: string;
}

export interface MergeResult {
  sha: string;
  merged: boolean;
}

export type FileChangeStatus = 'added' | 'modified' | 'removed' | 'renamed';

export interface DiffLine {
  type: 'add' | 'del' | 'context';
  /** 1-indexed line number in the pre-image (null for added lines). */
  oldLine: number | null;
  /** 1-indexed line number in the post-image (null for deleted lines). */
  newLine: number | null;
  content: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

/** Optional inline review comment (#419, V2.al). */
export interface InlineReviewComment {
  /** Repository-relative path. */
  path: string;
  /** 1-indexed line number in the diff's post-image. */
  line: number;
  /** Comment body, plain text or markdown. */
  body: string;
}

/** Arguments for VcsProvider.postReview (#419, V2.al). */
export interface PostReviewOpts {
  /** Review event verdict. Maps to GitHub's APPROVE / REQUEST_CHANGES / COMMENT. */
  event: 'approve' | 'request_changes' | 'comment';
  /** Review body, plain text or markdown. */
  body: string;
  /** Optional inline comments. Empty/unset is fine. */
  comments?: InlineReviewComment[];
}

/** One CI check run on a PR's head commit. */
export interface CiCheck {
  name: string;
  /** Workflow name for GitHub Actions runs; null for other check apps. */
  workflowName: string | null;
  status: 'queued' | 'in_progress' | 'completed';
  /** Lower-case GitHub conclusion (`success`, `failure`, …); null while running. */
  conclusion: string | null;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

/** Overall CI state of a PR's head commit, derived from its check runs. */
export type CiState = 'passing' | 'failing' | 'pending' | 'none';

export interface CiSummary {
  state: CiState;
  /** Latest run per check name (re-runs replace earlier attempts). */
  checks: CiCheck[];
}

/**
 * Live read-only view of a PR, used by the changeset pages to show
 * state, size and CI without storing GitHub's copy of it.
 */
export interface PullRequestSnapshot {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  createdAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  headBranch: string;
  baseBranch: string;
  headSha: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Null when CI could not be read (e.g. the App has no checks permission). */
  ci: CiSummary | null;
  /**
   * Whether the PR merges cleanly into its base: `conflicting` when it
   * doesn't, `unknown` while GitHub is still working it out. Optional:
   * providers and fixtures that don't read it leave it out.
   */
  mergeable?: 'mergeable' | 'conflicting' | 'unknown' | null;
  /** Author email of the head commit, when the provider read it. */
  headAuthorEmail?: string | null;
}

/** A commit compared with a branch (see GitHubProvider.compareWithBranch). */
export interface BranchComparison {
  /** Commits on the branch the commit doesn't have. */
  behindBy: number;
  /** Commits the commit has that the branch doesn't. */
  aheadBy: number;
  /** The branch's tip. */
  baseSha: string;
  mergeBaseSha: string | null;
}

export interface PullRequestCommit {
  sha: string;
  headline: string;
  body: string;
  committedAt: string | null;
  url: string | null;
}

export interface PullRequestFileStat {
  path: string;
  additions: number;
  deletions: number;
  /** Lower-case GitHub change type: added, modified, deleted, renamed, copied, changed. */
  changeType: string;
}

/** Snapshot plus the body, commits and per-file stats for the detail page. */
export interface PullRequestDetail extends PullRequestSnapshot {
  body: string | null;
  commits: PullRequestCommit[];
  files: PullRequestFileStat[];
}

/**
 * Snapshot of a merged PR needed by the promote engine (#471) — it
 * needs the merge commit SHA to cherry-pick onto the release branch
 * and the parent count to pick between `git cherry-pick` and `git
 * cherry-pick -m 1`. Also used by drop/revert to open a revert PR.
 */
export interface MergedPullRequest {
  number: number;
  title: string;
  body: string | null;
  url: string;
  /** Commit on the base branch after the PR merged. Null for unmerged PRs. */
  mergeCommitSha: string | null;
  mergedAt: string | null;
  /**
   * True when the merge commit has 2+ parents (true merge); false for
   * squash- or rebase-merged PRs (single-parent commit). Cherry-pick of
   * the former needs `-m 1` to pick the first-parent diff.
   */
  isMergeCommit: boolean;
  /** PR head branch ref, used by drop to derive a slug. */
  headBranch: string;
}

/**
 * Inputs to dispatch a `workflow_dispatch` event on a GitHub Actions
 * workflow file (#471). Used by `manual_workflow` PromotionStrategy
 * after the release branch is built.
 */
export interface DispatchWorkflowOpts {
  workflowFilename: string;
  /** Ref the workflow runs against — usually the release branch. */
  ref: string;
  inputs?: Record<string, string>;
}

export interface PullRequestFile {
  path: string;
  /** Source path when the file was renamed; null otherwise. */
  oldPath: string | null;
  status: FileChangeStatus;
  additions: number;
  deletions: number;
  /** Parsed hunks. Empty array for binary or rename-only files. */
  hunks: DiffHunk[];
}

export type VcsEvent =
  | { kind: 'pull_request'; action: string; prNumber: number; repoFullName: string; raw: unknown }
  | { kind: 'workflow_run'; action: string; runId: number; repoFullName: string; raw: unknown }
  | { kind: 'check_run'; action: string; repoFullName: string; raw: unknown }
  | { kind: 'installation'; action: string; installationId: string; raw: unknown }
  | { kind: 'issues'; action: string; issueNumber: number; repoFullName: string; raw: unknown }
  | { kind: 'unknown'; raw: unknown };

export interface VcsProvider {
  readonly id: 'github' | 'gitlab' | 'gitea';

  cloneIntoWorkspace(repo: ConnectedRepoRef, ref: string, dest: string): Promise<void>;
  fetchUpdate(workspace: string, ref: string, repo: ConnectedRepoRef): Promise<void>;

  /**
   * Mint a short-lived clone-capable token for the given installation
   * (V2.ag / ADR-0009). The supervisor uses this to construct a clone
   * URL that the BYO agent can use inside its own sandbox via
   * `driver.exec('git clone ...')` — keeps the user's GitHub App
   * credentials on the supervisor side rather than handing them to
   * the agent.
   *
   * GitHub returns a 1-hour installation token. GitLab / Gitea may
   * throw `not implemented` until their BYO story lands; the
   * supervisor falls back to the host-side bootstrap for those.
   */
  getInstallationToken(installationId: string, scope?: InstallationTokenScope): Promise<string>;

  /**
   * Create `name` from `fromRef`. `fromRef` is resolved against an
   * allowlist (HEAD, local branches, origin/<branch>); both values are
   * validated so they can never be interpreted as git options.
   */
  createBranch(workspace: string, name: string, fromRef: string): Promise<void>;
  commit(workspace: string, opts: CommitOpts): Promise<string>;
  /**
   * Push `refs/heads/<branch>` to the same ref on `repo`. Auth is passed
   * for this invocation only (never persisted). Refuses protected
   * branches and, unless `allowAnyBranchPrefix`, anything outside
   * `mergecrew/`.
   */
  push(workspace: string, branch: string, repo: ConnectedRepoRef, opts?: PushOpts): Promise<void>;
  /**
   * Apply a stored patch on top of `opts.baseBranch` in a throwaway clone
   * and push it as `opts.branch` (git apply only; nothing in the patch
   * runs). GitHub only today.
   */
  pushPatchAsBranch?(repo: ConnectedRepoRef, opts: PushPatchOpts): Promise<PushPatchResult>;

  openPullRequest(repo: ConnectedRepoRef, opts: PullRequestOpts): Promise<PullRequest>;
  /**
   * Trusted-only intake for pull requests (GitHub): throws unless the PR
   * was opened by someone with write access (or the mergecrew App), or
   * carries the approval label applied by such a person. Agent skills
   * that act on a PR by number call this first. Adapters without it
   * don't enforce intake.
   */
  assertPullRequestEligible?(repo: ConnectedRepoRef, prNumber: number): Promise<void>;
  commentOnPullRequest(repo: ConnectedRepoRef, prNumber: number, body: string): Promise<void>;
  /**
   * Post a structured PR review (#419, V2.al). Used by the runner to
   * surface the reviewer agent's verdict natively in GitHub so human
   * reviewers see it in the PR's Reviews tab rather than only in the
   * mergecrew UI. Adapters that don't support PR reviews (Gitea,
   * GitLab today) log a warning and resolve. The runner treats the
   * call as best-effort and never blocks the run on a failure here.
   */
  postReview(
    repo: ConnectedRepoRef,
    prNumber: number,
    opts: PostReviewOpts,
  ): Promise<void>;
  /**
   * Flip a draft PR to ready-for-review (#419, V2.al). Adapters that
   * don't support this (Gitea, GitLab today) log a warning. Called by
   * the runner only after the reviewer agent verdict is 'approve'.
   */
  markReadyForReview(repo: ConnectedRepoRef, prNumber: number): Promise<void>;
  mergePullRequest(repo: ConnectedRepoRef, prNumber: number, opts: MergeOpts): Promise<MergeResult>;
  revertPullRequest(repo: ConnectedRepoRef, prNumber: number): Promise<{ revertPrNumber: number }>;
  closePullRequest(repo: ConnectedRepoRef, prNumber: number): Promise<void>;
  /** Change an open pull request's title. GitHub only today. */
  updatePullRequestTitle?(repo: ConnectedRepoRef, prNumber: number, title: string): Promise<void>;

  listOpenPullRequests(repo: ConnectedRepoRef): Promise<PullRequest[]>;
  /**
   * State, size and (unless `withChecks: false`) CI of a set of PRs by
   * number, batched into as few host calls as possible. Used by the
   * changeset pages and by list views (#958) that show "PR #31 · merged"
   * (via `pullRequestStateOf`). PRs it doesn't find are left out.
   * Adapters without it return nothing and callers fall back to what
   * they stored.
   */
  getPullRequestSnapshots?(
    repo: ConnectedRepoRef,
    prNumbers: number[],
    opts?: { withChecks?: boolean },
  ): Promise<Map<number, PullRequestSnapshot>>;
  getDefaultBranch(repo: ConnectedRepoRef): Promise<string>;
  getFileAt(repo: ConnectedRepoRef, ref: string, path: string): Promise<{ contentBase64: string }>;
  getPullRequestFiles(repo: ConnectedRepoRef, prNumber: number): Promise<PullRequestFile[]>;
  /**
   * Fetch the bits of a merged PR the promote engine (#471) needs.
   * Returns `mergeCommitSha = null` if the PR isn't merged yet.
   */
  getMergedPullRequest(repo: ConnectedRepoRef, prNumber: number): Promise<MergedPullRequest>;
  /**
   * Dispatch a `workflow_dispatch` event (#471). Adapters that don't
   * support workflow dispatch (Gitea, GitLab) should throw a clear
   * error rather than silently no-op — the caller chose this strategy
   * explicitly and a silent no-op masks a misconfiguration.
   */
  dispatchWorkflow(repo: ConnectedRepoRef, opts: DispatchWorkflowOpts): Promise<void>;

  verifyWebhookSignature(headers: Record<string, string>, body: Buffer, secret: string): Promise<boolean>;
  parseWebhookEvent(headers: Record<string, string>, body: Buffer): VcsEvent;
}
