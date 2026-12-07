import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertPushableBranch,
  assertValidBranchName,
  basicAuth,
  gitClone,
  gitCommitAll,
  gitCreateBranch,
  gitFetch,
  gitApplyPatchToBranch,
  gitPush,
  gitRevertToBranch,
  type GitHttpAuth,
} from './safe-git.js';
import type {
  BranchComparison,
  CiCheck,
  CiState,
  CiSummary,
  CommitOpts,
  ConnectedRepoRef,
  DispatchWorkflowOpts,
  InstallationTokenScope,
  PushOpts,
  FileChangeStatus,
  MergeOpts,
  MergeResult,
  MergedPullRequest,
  PostReviewOpts,
  PullRequest,
  PullRequestDetail,
  PullRequestFile,
  PullRequestOpts,
  PullRequestSnapshot,
  PullRequestState,
  PushPatchOpts,
  PushPatchResult,
  VcsEvent,
  VcsProvider,
} from './types.js';
import { parseUnifiedPatch } from './parse-patch.js';
import {
  GitHubTrustGate,
  IneligibleGitHubItemError,
  type GitHubIssueEvent,
  type GitHubTrustPolicy,
  type TrustCache,
} from '@mergecrew/domain';

/**
 * The only supported way to build a {@link GitHubProvider} outside this
 * package. `authorizeInstallation` is mandatory: it runs before every
 * installation-token mint and must throw for an installation that the
 * caller's org doesn't own. Apps wire it to the org binding
 * (`org_github_installations`); a repo-wide test fails on any other
 * `new GitHubProvider(...)`.
 */
export function createBoundGitHubProvider(
  cfg: GitHubProviderConfig & { authorizeInstallation: (installationId: string) => Promise<void> },
): GitHubProvider {
  if (typeof cfg.authorizeInstallation !== 'function') {
    throw new Error('createBoundGitHubProvider: authorizeInstallation is required');
  }
  return new GitHubProvider(cfg);
}

/** What a delegated token minter receives (see `GitHubProviderConfig.mintInstallationToken`). */
export interface InstallationTokenRequest {
  installationId: string;
  repositoryIds?: number[];
  repositoryNames?: string[];
  permissions?: Record<string, 'read' | 'write'>;
}

export interface GitHubProviderConfig {
  appId: string;
  /** App private key. Not needed (may be empty) when `mintInstallationToken` is set. */
  privateKey: string;
  /**
   * Delegate installation-token minting instead of signing App JWTs
   * locally. The runner uses this so it never holds the App private key:
   * the API mints a token scoped to the step's repository. The
   * `authorizeInstallation` check still runs first.
   */
  mintInstallationToken?: (req: InstallationTokenRequest) => Promise<string>;
  clientId?: string;
  clientSecret?: string;
  /**
   * GitHub Enterprise Server support (#205). When unset, the adapter
   * targets github.com via the default api.github.com REST surface.
   * Set to e.g. `https://github.example.com` for GHES — the adapter
   * derives the API URL (`<baseUrl>/api/v3`) and clone URL host from
   * it. The webhook + auth-app machinery is identical between
   * github.com and GHES, so no other plumbing changes.
   */
  baseUrl?: string;
  /**
   * Called before every installation-token mint (clone, push, PR, API
   * calls, `getInstallationToken`). Must throw when the installation is
   * not allowed for the caller — the runner uses it to refuse
   * installations that aren't bound to the repo's org.
   */
  authorizeInstallation?: (installationId: string) => Promise<void>;
  /**
   * Trusted-only intake for pull requests (see `@mergecrew/domain`
   * github-trust): approval label + per-run permission cache.
   */
  trustPolicy?: GitHubTrustPolicy & { cache?: TrustCache };
}

export class GitHubProvider implements VcsProvider {
  readonly id = 'github' as const;
  private auth: ReturnType<typeof createAppAuth> | null;
  private mintDelegated?: (req: InstallationTokenRequest) => Promise<string>;
  private appId: string;
  private privateKey: string;
  private apiUrl: string;
  private host: string;
  private authorizeInstallation?: (installationId: string) => Promise<void>;
  private trustPolicy: GitHubTrustPolicy & { cache?: TrustCache };

  constructor(cfg: GitHubProviderConfig) {
    this.appId = cfg.appId;
    this.authorizeInstallation = cfg.authorizeInstallation;
    this.trustPolicy = cfg.trustPolicy ?? {};
    this.privateKey = cfg.privateKey;
    const { apiUrl, host } = resolveBaseUrls(cfg.baseUrl);
    this.apiUrl = apiUrl;
    this.host = host;
    this.mintDelegated = cfg.mintInstallationToken;
    if (!cfg.privateKey && !cfg.mintInstallationToken) {
      throw new Error('GitHubProvider: a private key or mintInstallationToken is required');
    }
    this.auth = !cfg.privateKey
      ? null
      : createAppAuth({
          appId: cfg.appId,
          privateKey: cfg.privateKey,
          clientId: cfg.clientId,
          clientSecret: cfg.clientSecret,
          // auth-app honors `request.baseUrl` for the token-fetch endpoint;
          // setting it here keeps GHES auth flowing through the right host.
          ...(cfg.baseUrl ? { request: { baseUrl: apiUrl } as any } : {}),
        });
  }

  // ─── tokens ─────────────────────────────────────────────────────────────

  /**
   * Mint an installation token. Every mint (clone, fetch, push, PR / API
   * calls, `getInstallationToken`, revert) goes through here, so the
   * `authorizeInstallation` binding check always runs first. When
   * `scope` names a repository and/or permissions, the token is
   * down-scoped to exactly that (GitHub enforces it server-side) — a
   * leaked token cannot touch other repos in the customer's
   * installation or exceed the operation's needs.
   */
  private async tokenFor(installationId: string, scope?: InstallationTokenScope): Promise<string> {
    if (this.authorizeInstallation) await this.authorizeInstallation(installationId);
    const req: Record<string, unknown> = { type: 'installation', installationId: Number(installationId) };
    if (scope?.repoId && /^\d+$/.test(scope.repoId)) {
      req.repositoryIds = [Number(scope.repoId)];
    } else if (scope?.repoFullName) {
      req.repositoryNames = [parseRepo(scope.repoFullName).name];
    }
    if (scope?.permissions) req.permissions = scope.permissions;
    if (this.mintDelegated) {
      return this.mintDelegated({
        installationId,
        repositoryIds: req.repositoryIds as number[] | undefined,
        repositoryNames: req.repositoryNames as string[] | undefined,
        permissions: scope?.permissions,
      });
    }
    const r: any = await this.auth!(req as any);
    return r.token;
  }

  /**
   * Public access to an installation token (#550) for the runner's other
   * GitHub-backed adapters. Callers should pass a `scope`; without one
   * the token is installation-wide.
   */
  async getInstallationToken(installationId: string, scope?: InstallationTokenScope): Promise<string> {
    return this.tokenFor(installationId, scope);
  }

  private async kit(repo: ConnectedRepoRef, permissions: Record<string, 'read' | 'write'>): Promise<Octokit> {
    const token = await this.tokenFor(repo.installationId, scopeFor(repo, permissions));
    return new Octokit({ auth: token, baseUrl: this.apiUrl });
  }

  private cleanUrl(repoFullName: string): string {
    parseRepo(repoFullName);
    return `https://${this.host}/${repoFullName}.git`;
  }

  private async gitAuth(repo: ConnectedRepoRef, permissions: Record<string, 'read' | 'write'>): Promise<GitHttpAuth> {
    const token = await this.tokenFor(repo.installationId, scopeFor(repo, permissions));
    return basicAuth(`https://${this.host}`, 'x-access-token', token);
  }

  // ─── workspace ──────────────────────────────────────────────────────────
  //
  // All workspace git goes through `safe-git` (minimal env, hooks /
  // fsmonitor / filters disabled, repo config validated). The token is
  // passed per invocation and never lands in `.git/config`.

  async cloneIntoWorkspace(repo: ConnectedRepoRef, ref: string, dest: string): Promise<void> {
    await gitClone({
      cleanUrl: this.cleanUrl(repo.repoFullName),
      ref,
      dest,
      auth: await this.gitAuth(repo, PERMS.read),
    });
  }

  async fetchUpdate(workspace: string, ref: string, repo: ConnectedRepoRef): Promise<void> {
    await gitFetch(workspace, this.cleanUrl(repo.repoFullName), ref, await this.gitAuth(repo, PERMS.read));
  }

  async createBranch(workspace: string, name: string, fromRef: string): Promise<void> {
    await gitCreateBranch(workspace, name, fromRef);
  }

  async commit(workspace: string, opts: CommitOpts): Promise<string> {
    return gitCommitAll(workspace, opts);
  }

  async push(workspace: string, branch: string, repo: ConnectedRepoRef, opts: PushOpts = {}): Promise<void> {
    // Validate before minting a write token.
    if (!opts.allowAnyBranchPrefix) assertPushableBranch(branch, [...(opts.protectedBranches ?? []), repo.defaultBranch]);
    await gitPush(workspace, this.cleanUrl(repo.repoFullName), branch, await this.gitAuth(repo, PERMS.push), {
      ...opts,
      protectedBranches: [...(opts.protectedBranches ?? []), repo.defaultBranch],
    });
  }

  /**
   * Push a stored patch as `branch` on top of `opts.baseBranch`, from a
   * throwaway clone (see `gitApplyPatchToBranch`). The default branch and
   * `baseBranch` are never pushed to.
   */
  async pushPatchAsBranch(repo: ConnectedRepoRef, opts: PushPatchOpts): Promise<PushPatchResult> {
    assertPushableBranch(opts.branch, [opts.baseBranch, repo.defaultBranch]);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mergecrew-patch-'));
    try {
      return await gitApplyPatchToBranch({
        dir: path.join(tmp, 'repo'),
        cleanUrl: this.cleanUrl(repo.repoFullName),
        auth: await this.gitAuth(repo, PERMS.push),
        baseBranch: opts.baseBranch,
        branch: opts.branch,
        patch: opts.patch,
        message: opts.message,
        authorName: opts.authorName,
        authorEmail: opts.authorEmail,
        protectedBranches: [repo.defaultBranch],
        beforePush: opts.beforePush,
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  // ─── PR operations ──────────────────────────────────────────────────────

  async openPullRequest(repo: ConnectedRepoRef, opts: PullRequestOpts): Promise<PullRequest> {
    const kit = await this.kit(repo, PERMS.prWrite);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.pulls.create({
      owner,
      repo: name,
      head: opts.head,
      base: opts.base,
      title: opts.title,
      body: opts.body,
      draft: !!opts.draft,
    });
    return {
      number: r.data.number,
      url: r.data.html_url,
      branch: opts.head,
      state: r.data.state === 'closed' ? (r.data.merged_at ? 'merged' : 'closed') : 'open',
    };
  }

  /**
   * Trusted-only intake for a PR: opened by someone with write access
   * (or this App's bot), or approved with the label by such a person.
   * Fail-closed on any API error.
   */
  async assertPullRequestEligible(repo: ConnectedRepoRef, prNumber: number): Promise<void> {
    const kit = await this.kit(repo, { pull_requests: 'read', issues: 'read', metadata: 'read' });
    const { owner, name } = parseRepo(repo.repoFullName);
    const gate = new GitHubTrustGate(
      {
        getPermission: async (login) => {
          const r = await kit.request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
            owner,
            repo: name,
            username: login,
          });
          const d = r.data as { role_name?: string | null; permission?: string | null };
          return d.role_name ?? d.permission ?? null;
        },
        listIssueEvents: async (number) =>
          (await kit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/events', {
            owner,
            repo: name,
            issue_number: number,
            per_page: 100,
          })) as GitHubIssueEvent[],
      },
      this.trustPolicy,
      this.trustPolicy.cache,
    );
    let pr: any;
    try {
      pr = (await kit.pulls.get({ owner, repo: name, pull_number: prNumber })).data;
    } catch {
      throw new IneligibleGitHubItemError('pull request', prNumber, gate.approvalLabel);
    }
    const e = await gate.eligibility({
      number: prNumber,
      user: pr.user,
      author_association: pr.author_association,
      labels: pr.labels,
    });
    if (!e.eligible) throw new IneligibleGitHubItemError('pull request', prNumber, gate.approvalLabel);
  }

  async commentOnPullRequest(repo: ConnectedRepoRef, prNumber: number, body: string): Promise<void> {
    const kit = await this.kit(repo, PERMS.prWrite);
    const { owner, name } = parseRepo(repo.repoFullName);
    await kit.issues.createComment({ owner, repo: name, issue_number: prNumber, body });
  }

  async postReview(
    repo: ConnectedRepoRef,
    prNumber: number,
    opts: PostReviewOpts,
  ): Promise<void> {
    const kit = await this.kit(repo, PERMS.prWrite);
    const { owner, name } = parseRepo(repo.repoFullName);
    // GitHub's review API takes uppercase events; map our union to it.
    const event =
      opts.event === 'approve'
        ? 'APPROVE'
        : opts.event === 'request_changes'
          ? 'REQUEST_CHANGES'
          : 'COMMENT';
    await kit.pulls.createReview({
      owner,
      repo: name,
      pull_number: prNumber,
      event,
      body: opts.body,
      // Inline comments shape: { path, line, side: 'RIGHT', body }. We
      // emit only post-image (RIGHT) comments — the reviewer agent
      // points at the proposed code, not the pre-image. `comments` is
      // intentionally omitted when empty so we don't trip GitHub's
      // "comments must be a non-empty array if provided" validation.
      ...(opts.comments && opts.comments.length > 0
        ? {
            comments: opts.comments.map((c) => ({
              path: c.path,
              line: c.line,
              side: 'RIGHT' as const,
              body: c.body,
            })),
          }
        : {}),
    });
  }

  async markReadyForReview(repo: ConnectedRepoRef, prNumber: number): Promise<void> {
    // GitHub's markPullRequestReadyForReview mutation is FORBIDDEN for an
    // installation token without contents:write, even with
    // pull_requests:write.
    const kit = await this.kit(repo, PERMS.markReady);
    const { owner, name } = parseRepo(repo.repoFullName);
    // Need the PR's node_id for the GraphQL mutation. REST PR object
    // exposes it on `data.node_id`.
    const pr = await kit.pulls.get({ owner, repo: name, pull_number: prNumber });
    const nodeId = pr.data.node_id;
    if (!nodeId) {
      // Shouldn't happen on any current GH response, but bail loudly
      // rather than send an undefined into GraphQL.
      throw new Error(`GitHub PR #${prNumber} missing node_id`);
    }
    await kit.graphql<{ markPullRequestReadyForReview: { pullRequest: { isDraft: boolean } } }>(
      `mutation MarkReady($id: ID!) {
        markPullRequestReadyForReview(input: { pullRequestId: $id }) {
          pullRequest { isDraft }
        }
      }`,
      { id: nodeId },
    );
  }

  async mergePullRequest(
    repo: ConnectedRepoRef,
    prNumber: number,
    opts: MergeOpts,
  ): Promise<MergeResult> {
    const kit = await this.kit(repo, PERMS.merge);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.pulls.merge({
      owner,
      repo: name,
      pull_number: prNumber,
      merge_method: opts.method,
      commit_title: opts.commitTitle,
      commit_message: opts.commitMessage,
      sha: opts.sha,
    });
    return { sha: r.data.sha, merged: r.data.merged };
  }

  /**
   * GitHub's REST `mergeable_state` for one PR (`behind`, `dirty`,
   * `clean`, `blocked`, `unstable`, `unknown`, ...), or null when the PR
   * doesn't exist. `behind` shows only where branch protection requires
   * branches to be up to date before merging.
   */
  async getPullRequestMergeState(repo: ConnectedRepoRef, prNumber: number): Promise<string | null> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    try {
      const r = await kit.pulls.get({ owner, repo: name, pull_number: prNumber });
      return typeof r.data.mergeable_state === 'string' ? r.data.mergeable_state : null;
    } catch (err: any) {
      if (err?.status === 404) return null;
      throw err;
    }
  }

  /**
   * How a commit (a PR head) stands against a branch (its base), from the
   * compare API: `behindBy` counts the branch's commits the head lacks,
   * `baseSha` is the branch's tip. Null when either side is gone.
   */
  async compareWithBranch(
    repo: ConnectedRepoRef,
    branch: string,
    headSha: string,
  ): Promise<BranchComparison | null> {
    if (!branch || !headSha) return null;
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    try {
      // One commit per page: only the counts and the tips are read.
      const r = await kit.repos.compareCommitsWithBasehead({
        owner,
        repo: name,
        basehead: `${branch}...${headSha}`,
        per_page: 1,
      });
      const baseSha = r.data.base_commit?.sha;
      if (typeof baseSha !== 'string' || typeof r.data.behind_by !== 'number') return null;
      return {
        behindBy: r.data.behind_by,
        aheadBy: typeof r.data.ahead_by === 'number' ? r.data.ahead_by : 0,
        baseSha,
        mergeBaseSha:
          typeof r.data.merge_base_commit?.sha === 'string' ? r.data.merge_base_commit.sha : null,
      };
    } catch (err: any) {
      if (err?.status === 404) return null;
      throw err;
    }
  }

  async revertPullRequest(
    repo: ConnectedRepoRef,
    prNumber: number,
  ): Promise<{ revertPrNumber: number }> {
    // Open a new PR that reverts the merged commit. We do this client-side:
    //   1) fetch the PR
    //   2) clone temp workspace, run `git revert <sha>` on the default branch, push
    //   3) open a PR
    const kit = await this.kit(repo, PERMS.revert);
    const { owner, name } = parseRepo(repo.repoFullName);
    const pr = await kit.pulls.get({ owner, repo: name, pull_number: prNumber });
    const mergeSha = pr.data.merge_commit_sha;
    if (!mergeSha) throw new Error(`PR #${prNumber} not merged`);
    const branch = `mergecrew/revert-${prNumber}-${shortSha(mergeSha)}`;

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mergecrew-revert-'));
    try {
      await gitRevertToBranch({
        dir: path.join(tmp, 'repo'),
        cleanUrl: this.cleanUrl(repo.repoFullName),
        auth: await this.gitAuth(repo, PERMS.push),
        baseBranch: repo.defaultBranch,
        branch,
        mergeSha,
      });

      const r = await kit.pulls.create({
        owner,
        repo: name,
        head: branch,
        base: repo.defaultBranch,
        title: `Revert "${pr.data.title}"`,
        body: `Reverts #${prNumber} via Mergecrew.`,
      });
      return { revertPrNumber: r.data.number };
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  async closePullRequest(repo: ConnectedRepoRef, prNumber: number): Promise<void> {
    const kit = await this.kit(repo, PERMS.prWrite);
    const { owner, name } = parseRepo(repo.repoFullName);
    await kit.pulls.update({ owner, repo: name, pull_number: prNumber, state: 'closed' });
  }

  async updatePullRequestTitle(
    repo: ConnectedRepoRef,
    prNumber: number,
    title: string,
  ): Promise<void> {
    const kit = await this.kit(repo, PERMS.prWrite);
    const { owner, name } = parseRepo(repo.repoFullName);
    await kit.pulls.update({ owner, repo: name, pull_number: prNumber, title });
  }

  /** The open PR whose head is `branch` on this same repository (not a fork), or null. */
  async findOpenPullRequestForBranch(
    repo: ConnectedRepoRef,
    branch: string,
  ): Promise<PullRequest | null> {
    assertValidBranchName(branch);
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.pulls.list({
      owner,
      repo: name,
      state: 'open',
      head: `${owner}:${branch}`,
      per_page: 5,
    });
    const p = r.data.find((x) => x.head.ref === branch);
    return p ? { number: p.number, url: p.html_url, branch: p.head.ref, state: 'open' } : null;
  }

  async listOpenPullRequests(repo: ConnectedRepoRef): Promise<PullRequest[]> {
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.pulls.list({ owner, repo: name, state: 'open', per_page: 50 });
    return r.data.map((p) => ({
      number: p.number,
      url: p.html_url,
      branch: p.head.ref,
      state: 'open',
    }));
  }

  async getDefaultBranch(repo: ConnectedRepoRef): Promise<string> {
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.repos.get({ owner, repo: name });
    return r.data.default_branch;
  }

  async getFileAt(
    repo: ConnectedRepoRef,
    ref: string,
    filepath: string,
  ): Promise<{ contentBase64: string }> {
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.repos.getContent({ owner, repo: name, path: filepath, ref });
    const data = r.data as any;
    if (Array.isArray(data) || data.type !== 'file' || typeof data.content !== 'string') {
      throw new Error(`not a file or unsupported: ${filepath}`);
    }
    return { contentBase64: data.content };
  }

  /**
   * Every path in the repo at `ref` (one recursive tree call). GitHub
   * cuts very large trees short and says so with `truncated`. Used by the
   * "New task" context picker; read-only, repo-scoped token.
   */
  async listTree(
    repo: ConnectedRepoRef,
    ref: string,
  ): Promise<{ entries: Array<{ path: string; type: 'file' | 'dir' }>; truncated: boolean }> {
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    const r = await kit.git.getTree({ owner, repo: name, tree_sha: ref, recursive: 'true' });
    const entries: Array<{ path: string; type: 'file' | 'dir' }> = [];
    for (const e of r.data.tree) {
      if (!e.path) continue;
      if (e.type === 'tree') entries.push({ path: e.path, type: 'dir' });
      else if (e.type === 'blob') entries.push({ path: e.path, type: 'file' });
    }
    return { entries, truncated: Boolean(r.data.truncated) };
  }

  async getPullRequestFiles(
    repo: ConnectedRepoRef,
    prNumber: number,
  ): Promise<PullRequestFile[]> {
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    // Paginate — large PRs return >100 files.
    const files = await kit.paginate(kit.pulls.listFiles, {
      owner,
      repo: name,
      pull_number: prNumber,
      per_page: 100,
    });
    return files.map((f) => ({
      path: f.filename,
      oldPath: f.previous_filename ?? null,
      status: mapStatus(f.status),
      additions: f.additions,
      deletions: f.deletions,
      hunks: parseUnifiedPatch(f.patch),
    }));
  }

  // ─── installation repos ────────────────────────────────────────────────

  /**
   * List the repos the App's installation has been granted access to.
   * Used by the BFF after a fresh install to populate a repo dropdown
   * (#184) so the user doesn't have to retype names the App already knows.
   * Pages through GitHub's 100-per-page cap.
   */
  async listInstallationRepos(
    installationId: string,
  ): Promise<Array<{ repoId: string; repoFullName: string; defaultBranch: string; private: boolean }>> {
    // Installation-wide by necessity (it enumerates repos), but
    // metadata-only.
    const token = await this.tokenFor(installationId, { permissions: { metadata: 'read' } });
    const kit = new Octokit({ auth: token, baseUrl: this.apiUrl });
    const repos = await kit.paginate(kit.apps.listReposAccessibleToInstallation, {
      per_page: 100,
    });
    return repos.map((r: any) => ({
      repoId: String(r.id),
      repoFullName: r.full_name,
      defaultBranch: r.default_branch ?? 'main',
      private: !!r.private,
    }));
  }

  // ─── PR snapshots for the changeset pages ───────────────────────────────

  /**
   * State, size and (optionally) CI for several PRs. The single batch PR
   * lookup: the changeset pages use the full snapshot, list views (#958)
   * only `pullRequestStateOf(snapshot)`. PRs are split into batches of at
   * most {@link PR_SNAPSHOT_BATCH} (one GraphQL request each) that run in
   * parallel and share one token per permission set. Missing PRs are left
   * out of the map; any batch failing fails the call. CI needs
   * `checks: read`; if the App doesn't hold it, the token mint fails and
   * we retry without CI, so `ci` comes back null instead of the whole
   * call failing. Pass `withChecks: false` to skip CI (a lighter query,
   * read-only token).
   */
  async getPullRequestSnapshots(
    repo: ConnectedRepoRef,
    prNumbers: number[],
    opts: { withChecks?: boolean } = {},
  ): Promise<Map<number, PullRequestSnapshot>> {
    const numbers = [...new Set(prNumbers.filter((n) => Number.isInteger(n) && n > 0))];
    const out = new Map<number, PullRequestSnapshot>();
    if (numbers.length === 0) return out;
    const { owner, name } = parseRepo(repo.repoFullName);
    // One token per permission set for the whole call. A failed `checks`
    // mint is shared too, so every batch falls back after one attempt.
    const kits = new Map<boolean, Promise<Octokit>>();
    const kitFor = (withChecks: boolean): Promise<Octokit> => {
      let kit = kits.get(withChecks);
      if (!kit) {
        kit = this.kit(repo, withChecks ? PERMS.readChecks : PERMS.read);
        kits.set(withChecks, kit);
      }
      return kit;
    };
    const fetchBatch = async (batch: number[]) => {
      const run = async (withChecks: boolean) => {
        const kit = await kitFor(withChecks);
        const fields = prSnapshotFields(withChecks);
        const aliases = batch.map((n) => `pr${n}: pullRequest(number: ${n}) { ${fields} }`).join('\n');
        return graphqlPartial(kit, `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${aliases} } }`, { owner, name });
      };
      const { data, withChecks } =
        opts.withChecks === false ? { data: await run(false), withChecks: false } : await withChecksFallback(run);
      const repoNode = (data as any)?.repository ?? {};
      for (const n of batch) {
        const node = repoNode[`pr${n}`];
        if (node) out.set(n, toSnapshot(node, withChecks));
      }
    };
    await mapWithConcurrency(snapshotBatches(numbers), PR_SNAPSHOT_CONCURRENCY, fetchBatch);
    return out;
  }

  /**
   * One PR with its body, commits (first 100) and per-file stats (first
   * 100). Returns null when the PR doesn't exist.
   */
  async getPullRequestDetail(repo: ConnectedRepoRef, prNumber: number): Promise<PullRequestDetail | null> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const { owner, name } = parseRepo(repo.repoFullName);
    const run = async (withChecks: boolean) => {
      const kit = await this.kit(repo, withChecks ? PERMS.readChecks : PERMS.read);
      const query = `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            ${prSnapshotFields(withChecks)}
            body
            commits(first: 100) { nodes { commit { oid messageHeadline messageBody committedDate url } } }
            files(first: 100) { nodes { path additions deletions changeType } }
          }
        }
      }`;
      return graphqlPartial(kit, query, { owner, name, number: prNumber });
    };
    const { data, withChecks } = await withChecksFallback(run);
    const node = (data as any)?.repository?.pullRequest;
    if (!node) return null;
    return {
      ...toSnapshot(node, withChecks),
      body: typeof node.body === 'string' ? node.body : null,
      commits: (node.commits?.nodes ?? [])
        .map((c: any) => c?.commit)
        .filter(Boolean)
        .map((c: any) => ({
          sha: String(c.oid),
          headline: String(c.messageHeadline ?? ''),
          body: String(c.messageBody ?? ''),
          committedAt: c.committedDate ?? null,
          url: c.url ?? null,
        })),
      files: (node.files?.nodes ?? []).filter(Boolean).map((f: any) => ({
        path: String(f.path),
        additions: Number(f.additions ?? 0),
        deletions: Number(f.deletions ?? 0),
        changeType: String(f.changeType ?? 'modified').toLowerCase(),
      })),
    };
  }

  // ─── promote engine helpers (#471) ──────────────────────────────────────

  async getMergedPullRequest(
    repo: ConnectedRepoRef,
    prNumber: number,
  ): Promise<MergedPullRequest> {
    const kit = await this.kit(repo, PERMS.read);
    const { owner, name } = parseRepo(repo.repoFullName);
    const pr = await kit.pulls.get({ owner, repo: name, pull_number: prNumber });
    const mergeSha = pr.data.merge_commit_sha;
    let isMergeCommit = false;
    if (mergeSha) {
      // Squash- and rebase-merges produce single-parent commits; true
      // merges have 2+ parents. Cherry-pick of the former is plain;
      // the latter needs `-m 1` to pick the first-parent diff.
      const commit = await kit.repos.getCommit({ owner, repo: name, ref: mergeSha });
      isMergeCommit = (commit.data.parents?.length ?? 1) >= 2;
    }
    return {
      number: pr.data.number,
      title: pr.data.title,
      body: pr.data.body ?? null,
      url: pr.data.html_url,
      mergeCommitSha: mergeSha,
      mergedAt: pr.data.merged_at,
      isMergeCommit,
      headBranch: pr.data.head.ref,
    };
  }

  async dispatchWorkflow(
    repo: ConnectedRepoRef,
    opts: DispatchWorkflowOpts,
  ): Promise<void> {
    const kit = await this.kit(repo, PERMS.dispatch);
    const { owner, name } = parseRepo(repo.repoFullName);
    await kit.actions.createWorkflowDispatch({
      owner,
      repo: name,
      workflow_id: opts.workflowFilename,
      ref: opts.ref,
      inputs: opts.inputs ?? {},
    });
  }

  // ─── webhooks ───────────────────────────────────────────────────────────

  async verifyWebhookSignature(
    headers: Record<string, string>,
    body: Buffer,
    secret: string,
  ): Promise<boolean> {
    // Fail closed: an empty key would let anyone compute a valid HMAC.
    if (!secret) return false;
    const sig = headers['x-hub-signature-256'] ?? headers['X-Hub-Signature-256'];
    if (!sig || !sig.startsWith('sha256=')) return false;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(body)
      .digest('hex');
    const provided = sig.slice('sha256='.length);
    if (provided.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
      return false;
    }
  }

  parseWebhookEvent(headers: Record<string, string>, body: Buffer): VcsEvent {
    const event = headers['x-github-event'] ?? headers['X-GitHub-Event'];
    const json = JSON.parse(body.toString('utf8'));
    switch (event) {
      case 'pull_request':
        return {
          kind: 'pull_request',
          action: json.action,
          prNumber: json.pull_request?.number,
          repoFullName: json.repository?.full_name,
          raw: json,
        };
      case 'workflow_run':
        return {
          kind: 'workflow_run',
          action: json.action,
          runId: json.workflow_run?.id,
          repoFullName: json.repository?.full_name,
          raw: json,
        };
      case 'check_run':
        return {
          kind: 'check_run',
          action: json.action,
          repoFullName: json.repository?.full_name,
          raw: json,
        };
      case 'issues':
        return {
          kind: 'issues',
          action: json.action,
          issueNumber: json.issue?.number,
          repoFullName: json.repository?.full_name,
          raw: json,
        };
      case 'installation':
      case 'installation_repositories':
        return {
          kind: 'installation',
          action: json.action,
          installationId: String(json.installation?.id),
          raw: json,
        };
      default:
        return { kind: 'unknown', raw: json };
    }
  }
}

/**
 * Map an optional `baseUrl` to the Octokit API URL + host used in clone
 * URLs (#205). For github.com the API lives at api.github.com and the
 * clone host is github.com. For GHES the operator gives us
 * `https://github.example.com`; the API lives at
 * `https://github.example.com/api/v3` and the clone host is
 * `github.example.com`.
 */
function resolveBaseUrls(baseUrl: string | undefined): { apiUrl: string; host: string } {
  if (!baseUrl) {
    return { apiUrl: 'https://api.github.com', host: 'github.com' };
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`invalid baseUrl: ${baseUrl}`);
  }
  const host = parsed.host;
  // Strip trailing slash for clean concatenation.
  const apiUrl = `${parsed.origin}/api/v3`;
  return { apiUrl, host };
}

/**
 * Minimal permission sets per operation. Requested on every mint so a
 * token never carries more than the call needs (GitHub refuses to mint
 * permissions the App does not hold, and silently drops none).
 */
const PERMS = {
  read: { contents: 'read', pull_requests: 'read', metadata: 'read' },
  readChecks: { contents: 'read', pull_requests: 'read', checks: 'read', metadata: 'read' },
  push: { contents: 'write', metadata: 'read' },
  prWrite: { pull_requests: 'write', contents: 'read', metadata: 'read' },
  markReady: { pull_requests: 'write', contents: 'write', metadata: 'read' },
  merge: { contents: 'write', pull_requests: 'write', metadata: 'read' },
  revert: { pull_requests: 'write', contents: 'read', metadata: 'read' },
  dispatch: { actions: 'write', contents: 'read', metadata: 'read' },
} as const satisfies Record<string, Record<string, 'read' | 'write'>>;

// ─── PR snapshot helpers ──────────────────────────────────────────────────

function prSnapshotFields(withChecks: boolean): string {
  const checks = withChecks
    ? `commits(last: 1) { nodes { commit { oid author { email } checkSuites(first: 20) { nodes {
         workflowRun { workflow { name } }
         checkRuns(first: 30) { nodes { name status conclusion detailsUrl startedAt completedAt } }
       } } } } }`
    : 'commits(last: 1) { nodes { commit { oid author { email } } } }';
  return `number title url state isDraft createdAt mergedAt closedAt mergeable
    additions deletions changedFiles headRefName baseRefName ${checks}`;
}

/**
 * GraphQL returns partial data plus `errors` when one aliased PR is
 * missing; octokit throws in that case. Keep the data we did get.
 */
async function graphqlPartial(kit: Octokit, query: string, vars: Record<string, unknown>): Promise<unknown> {
  try {
    return await kit.graphql(query, vars);
  } catch (err: any) {
    if (err && typeof err === 'object' && err.data && typeof err.data === 'object') return err.data;
    throw err;
  }
}

async function withChecksFallback(
  run: (withChecks: boolean) => Promise<unknown>,
): Promise<{ data: unknown; withChecks: boolean }> {
  try {
    return { data: await run(true), withChecks: true };
  } catch {
    return { data: await run(false), withChecks: false };
  }
}

function toSnapshot(node: any, withChecks: boolean): PullRequestSnapshot {
  const rawState = String(node.state ?? '').toUpperCase();
  const state: PullRequestSnapshot['state'] =
    rawState === 'MERGED' || node.mergedAt ? 'merged' : rawState === 'CLOSED' ? 'closed' : 'open';
  const head = node.commits?.nodes?.[0]?.commit ?? null;
  let ci: CiSummary | null = null;
  if (withChecks && head) {
    const runs: CiCheck[] = [];
    for (const suite of head.checkSuites?.nodes ?? []) {
      const workflowName = suite?.workflowRun?.workflow?.name ?? null;
      for (const r of suite?.checkRuns?.nodes ?? []) {
        if (!r) continue;
        runs.push({
          name: String(r.name ?? 'check'),
          workflowName,
          status: checkStatus(r.status),
          conclusion: r.conclusion ? String(r.conclusion).toLowerCase() : null,
          url: r.detailsUrl ?? null,
          startedAt: r.startedAt ?? null,
          completedAt: r.completedAt ?? null,
        });
      }
    }
    ci = summarizeChecks(runs);
  }
  return {
    number: Number(node.number),
    title: String(node.title ?? ''),
    url: String(node.url ?? ''),
    state,
    isDraft: !!node.isDraft,
    createdAt: node.createdAt ?? null,
    mergedAt: node.mergedAt ?? null,
    closedAt: node.closedAt ?? null,
    headBranch: String(node.headRefName ?? ''),
    baseBranch: String(node.baseRefName ?? ''),
    headSha: head?.oid ? String(head.oid) : null,
    additions: Number(node.additions ?? 0),
    deletions: Number(node.deletions ?? 0),
    changedFiles: Number(node.changedFiles ?? 0),
    ci,
    mergeable: mergeableOf(node.mergeable),
    headAuthorEmail: typeof head?.author?.email === 'string' ? head.author.email : null,
  };
}

/** GraphQL `MergeableState` (MERGEABLE / CONFLICTING / UNKNOWN), lower-cased. */
function mergeableOf(v: unknown): PullRequestSnapshot['mergeable'] {
  const s = typeof v === 'string' ? v.toUpperCase() : '';
  if (s === 'MERGEABLE') return 'mergeable';
  if (s === 'CONFLICTING') return 'conflicting';
  if (s === 'UNKNOWN') return 'unknown';
  return null;
}

/** A snapshot's state as list views show it: an open draft is `draft`. */
export function pullRequestStateOf(pr: Pick<PullRequestSnapshot, 'state' | 'isDraft'>): PullRequestState {
  return pr.state === 'open' && pr.isDraft ? 'draft' : pr.state;
}

function checkStatus(s: unknown): CiCheck['status'] {
  const v = String(s ?? '').toUpperCase();
  if (v === 'COMPLETED') return 'completed';
  if (v === 'IN_PROGRESS') return 'in_progress';
  return 'queued';
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);

/** Names of the checks whose latest run failed, in the summary's order. */
export function failingCheckNames(ci: CiSummary | null | undefined): string[] {
  if (!ci) return [];
  return ci.checks
    .filter(
      (c) => c.status === 'completed' && !!c.conclusion && FAILING_CONCLUSIONS.has(c.conclusion),
    )
    .map((c) => (c.workflowName ? `${c.workflowName} / ${c.name}` : c.name));
}

/**
 * Collapse check runs into one CI state. Re-runs share a name, so only
 * the latest run per (workflow, name) counts: a failure followed by a
 * green re-run is passing.
 */
export function summarizeChecks(runs: CiCheck[]): CiSummary {
  const latest = new Map<string, CiCheck>();
  const ts = (c: CiCheck) => Date.parse(c.startedAt ?? c.completedAt ?? '') || 0;
  for (const r of runs) {
    const key = `${r.workflowName ?? ''}\u0000${r.name}`;
    const prev = latest.get(key);
    if (!prev || ts(r) >= ts(prev)) latest.set(key, r);
  }
  const checks = [...latest.values()];
  let state: CiState = 'none';
  if (checks.some((c) => c.status === 'completed' && c.conclusion && FAILING_CONCLUSIONS.has(c.conclusion))) {
    state = 'failing';
  } else if (checks.some((c) => c.status !== 'completed')) {
    state = 'pending';
  } else if (checks.length > 0) {
    state = 'passing';
  }
  return { state, checks };
}

function scopeFor(
  repo: ConnectedRepoRef,
  permissions: Record<string, 'read' | 'write'>,
): InstallationTokenScope {
  return { repoId: repo.repoId, repoFullName: repo.repoFullName, permissions };
}

/**
 * Most PRs per GraphQL request in getPullRequestSnapshots. Each PR with CI
 * pulls up to 20 check suites of 30 runs, so smaller requests answer
 * faster and can run side by side.
 */
export const PR_SNAPSHOT_BATCH = 25;
/** GraphQL requests getPullRequestSnapshots keeps in flight at once. */
const PR_SNAPSHOT_CONCURRENCY = 4;

/** PR numbers split into the fewest batches of at most PR_SNAPSHOT_BATCH, evenly sized. */
export function snapshotBatches(numbers: number[]): number[][] {
  if (numbers.length === 0) return [];
  const count = Math.ceil(numbers.length / PR_SNAPSHOT_BATCH);
  const size = Math.ceil(numbers.length / count);
  const out: number[][] = [];
  for (let i = 0; i < numbers.length; i += size) out.push(numbers.slice(i, i + size));
  return out;
}

/** Runs `fn` over `items`, at most `limit` at a time. Rejects on the first failure. */
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const REPO_PART = /^[A-Za-z0-9_.-]+$/;

function parseRepo(full: string): { owner: string; name: string } {
  const parts = full.split('/');
  const [owner, name] = parts;
  if (parts.length !== 2 || !owner || !name || !REPO_PART.test(owner) || !REPO_PART.test(name) || name === '.' || name === '..') {
    throw new Error(`invalid repoFullName: ${full}`);
  }
  return { owner, name };
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function mapStatus(s: string): FileChangeStatus {
  // GitHub's `files[].status` covers added / removed / modified / renamed /
  // copied / changed / unchanged. We collapse copied into added and changed
  // and unchanged into modified — they don't carry distinct review intent.
  if (s === 'added' || s === 'copied') return 'added';
  if (s === 'removed') return 'removed';
  if (s === 'renamed') return 'renamed';
  return 'modified';
}
