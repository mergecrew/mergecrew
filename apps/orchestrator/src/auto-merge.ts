import type { Logger } from 'pino';
import { effectiveBaseBranch, withTenant } from '@mergecrew/db';
import type {
  BranchComparison,
  ConnectedRepoRef,
  MergeOpts,
  MergeResult,
  PullRequestFile,
  PullRequestSnapshot,
} from '@mergecrew/adapters-vcs';
import {
  UNFINISHED_APPROVAL_REASON,
  autoMergeDecision,
  branchUpdateModeOf,
  type AutoMergeInput,
  type BranchUpdateAttempt,
  type BranchUpdateMode,
} from '@mergecrew/domain';
import type { EmitInput } from '@mergecrew/eventlog';
import { appProviderForOrg } from './github-issue-client.js';
import {
  prismaBranchUpdateAttempts,
  startBranchUpdates,
  type StartBranchUpdate,
} from './branch-update.js';

/**
 * mergecrew merges its own pull requests (project setting
 * `autoMergePullRequests`). worker-cron enqueues one `auto-merge` job per
 * opted-in project every few minutes; each pass reads the project's open
 * mergecrew PRs and merges at most one that `autoMergeDecision` allows.
 *
 * The merge uses the GitHub App installation token, so it behaves like a
 * person's merge: workflows on the base branch run and `Closes #n` applies
 * (neither happens for a merge made with a workflow's GITHUB_TOKEN).
 */

/** Job name on the `github.issues` queue. */
export const AUTO_MERGE_JOB = 'auto-merge';
/** Changesets older than this aren't considered. */
export const AUTO_MERGE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Changesets one pass reads at most (newest first). */
export const AUTO_MERGE_MAX_CANDIDATES = 20;
/** Changeset statuses whose pull request may still be open. */
export const AUTO_MERGE_STATUSES = ['pr_open', 'testing', 'dev_deployed'] as const;

export interface AutoMergeTarget {
  organizationId: string;
  projectId: string;
  /** `defaultBranch` is the branch mergecrew opens PRs against. */
  repo: ConnectedRepoRef;
  threshold: number;
  sensitivePaths: string[];
  /**
   * mergecrew.yaml `autoMerge.updateBranches` (default `conflicting`: PRs
   * that conflict, or whose CI failed while behind their base).
   */
  updateBranches?: BranchUpdateMode;
  /**
   * The project or its organization has runs paused (e.g. a spend
   * checkpoint). Merging costs no model calls, so approved PRs still
   * merge; branch updates start runs, so they wait for the resume.
   */
  paused?: boolean;
}

export interface AutoMergeCandidate {
  changesetId: string;
  prNumber: number;
  branch: string;
  dailyRunId: string;
  workflowRunId: string | null;
  riskScore: number | null;
  runDone: boolean;
  reviewApproved: boolean;
  /**
   * The commit the deciding review was about, when the runner recorded
   * it. The approval only counts while the PR's head is that commit.
   */
  reviewedSha?: string | null;
  /** `reason` is set by the database store (absent in older test fakes). */
  approvals: Array<AutoMergeInput['approvals'][number] & { reason?: string }>;
}

/** Database reads; Prisma in production, in-memory in tests. */
export interface AutoMergeStore {
  loadTarget(organizationId: string, projectId: string): Promise<AutoMergeTarget | null>;
  listCandidates(target: AutoMergeTarget, now: Date): Promise<AutoMergeCandidate[]>;
  /** Earlier branch update runs per changeset (see branch-update.ts). */
  listBranchUpdates?(
    target: AutoMergeTarget,
    changesetIds: string[],
  ): Promise<Map<string, BranchUpdateAttempt[]>>;
}

/** The VCS calls a pass makes. `GitHubProvider` implements it. */
export interface AutoMergeVcs {
  getPullRequestSnapshots(
    repo: ConnectedRepoRef,
    prNumbers: number[],
    opts?: { withChecks?: boolean },
  ): Promise<Map<number, PullRequestSnapshot>>;
  getPullRequestFiles(repo: ConnectedRepoRef, prNumber: number): Promise<PullRequestFile[]>;
  mergePullRequest(repo: ConnectedRepoRef, prNumber: number, opts: MergeOpts): Promise<MergeResult>;
  /** REST `mergeable_state` of one PR; only read in `behind` mode. */
  getPullRequestMergeState?(repo: ConnectedRepoRef, prNumber: number): Promise<string | null>;
  /** A PR head compared with the base; only read for approved PRs whose CI failed. */
  compareWithBranch?(
    repo: ConnectedRepoRef,
    branch: string,
    headSha: string,
  ): Promise<BranchComparison | null>;
}

export interface AutoMergeDeps {
  logger: Logger;
  emit: (event: EmitInput) => Promise<unknown>;
  store?: AutoMergeStore;
  /** Null when the GitHub App isn't configured on this server. */
  vcsFor?: (organizationId: string) => AutoMergeVcs | null;
  now?: Date;
  /**
   * Start a branch update run for a PR that conflicts with its base
   * (Orchestrator.startBranchUpdate). Without it the pass only merges.
   */
  startBranchUpdate?: (req: StartBranchUpdate) => Promise<string | null>;
}

export interface AutoMergeResult {
  checked: number;
  merged: { changesetId: string; prNumber: number; sha: string } | null;
  /** Branch update runs this pass started. */
  updates?: Array<{ changesetId: string; prNumber: number; runId: string }>;
}

export const prismaAutoMergeStore: AutoMergeStore = {
  async loadTarget(organizationId, projectId) {
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findFirst({
        where: {
          id: projectId,
          organizationId,
          autoMergePullRequests: true,
          deletedAt: null,
          archivedAt: null,
          organization: { deletedAt: null },
        },
        select: {
          runsPausedAt: true,
          organization: { select: { runsPausedAt: true } },
          autoMergeThreshold: true,
          sensitivePaths: true,
          connectedRepo: {
            select: {
              vcsProvider: true,
              installationId: true,
              repoId: true,
              repoFullName: true,
              defaultBranch: true,
              basePrBranch: true,
              disabledAt: true,
            },
          },
        },
      }),
    );
    const repo = project?.connectedRepo;
    if (!project || !repo || repo.disabledAt || repo.vcsProvider !== 'github') return null;
    const sensitive = Array.isArray(project.sensitivePaths) ? project.sensitivePaths : [];
    const lifecycle = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({
        where: { projectId },
        orderBy: { version: 'desc' },
        select: { parsed: true },
      }),
    );
    return {
      organizationId,
      projectId,
      repo: {
        installationId: repo.installationId,
        repoId: repo.repoId ?? undefined,
        repoFullName: repo.repoFullName,
        defaultBranch: effectiveBaseBranch(repo),
      },
      threshold: project.autoMergeThreshold,
      sensitivePaths: sensitive.filter((p): p is string => typeof p === 'string' && p.length > 0),
      updateBranches: branchUpdateModeOf(lifecycle?.parsed),
      paused: project.runsPausedAt != null || project.organization.runsPausedAt != null,
    };
  },

  async listBranchUpdates(target, changesetIds) {
    return prismaBranchUpdateAttempts(target.organizationId, target.projectId, changesetIds);
  },

  async listCandidates(target, now) {
    const { organizationId, projectId } = target;
    const rows = await withTenant(organizationId, (tx) =>
      tx.changeset.findMany({
        where: {
          organizationId,
          projectId,
          prNumber: { not: null },
          status: { in: [...AUTO_MERGE_STATUSES] },
          isDryRun: false,
          droppedAt: null,
          createdAt: { gte: new Date(now.getTime() - AUTO_MERGE_WINDOW_MS) },
        },
        orderBy: { createdAt: 'desc' },
        take: AUTO_MERGE_MAX_CANDIDATES,
        select: {
          id: true,
          prNumber: true,
          branch: true,
          dailyRunId: true,
          workflowRunId: true,
          riskScore: true,
          dailyRun: { select: { status: true } },
          approvalRequests: { select: { resolvedAt: true, resolution: true, reason: true } },
        },
      }),
    );
    if (rows.length === 0) return [];
    const reviews = await withTenant(organizationId, (tx) =>
      tx.timelineEvent.findMany({
        where: {
          organizationId,
          projectId,
          changesetId: { in: rows.map((r) => r.id) },
          type: 'CHANGESET_REVIEW_POSTED',
        },
        orderBy: { occurredAt: 'desc' },
        select: { changesetId: true, payload: true },
      }),
    );
    // The latest review decides: it approved and every applicable
    // reviewer had approved (the runner then marked the PR ready).
    const approved = new Map<string, { ok: boolean; sha: string | null }>();
    for (const e of reviews) {
      if (!e.changesetId || approved.has(e.changesetId)) continue;
      const p = (e.payload ?? {}) as {
        verdict?: unknown;
        flippedToReady?: unknown;
        headSha?: unknown;
      };
      approved.set(e.changesetId, {
        ok: p.verdict === 'approve' && p.flippedToReady === true,
        sha: typeof p.headSha === 'string' ? p.headSha : null,
      });
    }
    // Oldest first, so pull requests merge in the order they were opened.
    return rows.reverse().map((r) => ({
      changesetId: r.id,
      prNumber: r.prNumber as number,
      branch: r.branch,
      dailyRunId: r.dailyRunId,
      workflowRunId: r.workflowRunId,
      riskScore: r.riskScore,
      runDone: r.dailyRun?.status === 'done',
      reviewApproved: approved.get(r.id)?.ok ?? false,
      reviewedSha: approved.get(r.id)?.sha ?? null,
      approvals: r.approvalRequests,
    }));
  },
};

/** worker-cron's `auto-merge` job for one project. Never throws. */
export async function runAutoMergeJob(
  data: { organizationId?: string; projectId?: string },
  deps: AutoMergeDeps,
): Promise<AutoMergeResult | null> {
  const { organizationId, projectId } = data;
  if (!organizationId || !projectId) return null;
  try {
    return await autoMergeProject(organizationId, projectId, deps);
  } catch (err) {
    deps.logger.warn({ projectId, err: (err as Error)?.message ?? err }, 'auto-merge: pass failed');
    return null;
  }
}

async function autoMergeProject(
  organizationId: string,
  projectId: string,
  deps: AutoMergeDeps,
): Promise<AutoMergeResult | null> {
  const store = deps.store ?? prismaAutoMergeStore;
  const now = deps.now ?? new Date();
  const target = await store.loadTarget(organizationId, projectId);
  if (!target) return null;
  const vcs = (deps.vcsFor ?? appProviderForOrg)(organizationId);
  if (!vcs) return null;
  const candidates = await store.listCandidates(target, now);
  const out: AutoMergeResult = { checked: 0, merged: null };
  if (candidates.length === 0) return out;
  const snapshots = await vcs.getPullRequestSnapshots(
    target.repo,
    candidates.map((c) => c.prNumber),
    { withChecks: true },
  );
  const log = deps.logger;
  for (const c of candidates) {
    const pr = snapshots.get(c.prNumber);
    if (!pr) continue;
    out.checked++;
    const input: AutoMergeInput = {
      pr: {
        state: pr.state,
        isDraft: pr.isDraft,
        baseBranch: pr.baseBranch,
        headBranch: pr.headBranch,
        ci: pr.ci?.state ?? null,
      },
      baseBranch: target.repo.defaultBranch,
      changesetBranch: c.branch,
      // An approval of another commit (the head moved since) doesn't count.
      reviewApproved:
        c.reviewApproved && (!c.reviewedSha || !pr.headSha || c.reviewedSha === pr.headSha),
      runDone: c.runDone,
      approvals: c.approvals,
      riskScore: c.riskScore,
      threshold: target.threshold,
      sensitivePaths: target.sensitivePaths,
      files: [],
    };
    // Everything but the changed files first; files cost a call per PR.
    const pre = autoMergeDecision(input);
    if (!pre.merge) {
      log.debug({ projectId, prNumber: c.prNumber, reason: pre.reason }, 'auto-merge: skipped');
      continue;
    }
    if (!pr.headSha) {
      log.debug({ projectId, prNumber: c.prNumber }, 'auto-merge: skipped, no head sha');
      continue;
    }
    try {
      const files = await vcs.getPullRequestFiles(target.repo, c.prNumber);
      if (files.length === 0) {
        log.debug({ projectId, prNumber: c.prNumber }, 'auto-merge: skipped, no changed files');
        continue;
      }
      const decision = autoMergeDecision({ ...input, files });
      if (!decision.merge) {
        log.debug(
          { projectId, prNumber: c.prNumber, reason: decision.reason },
          'auto-merge: skipped',
        );
        continue;
      }
      // `sha` makes GitHub refuse the merge if the head moved since the snapshot.
      const result = await vcs.mergePullRequest(target.repo, c.prNumber, {
        method: 'squash',
        sha: pr.headSha,
      });
      if (!result.merged) {
        log.info({ projectId, prNumber: c.prNumber }, 'auto-merge: GitHub did not merge');
        continue;
      }
      out.merged = { changesetId: c.changesetId, prNumber: c.prNumber, sha: result.sha };
      log.info({ projectId, prNumber: c.prNumber, sha: result.sha }, 'auto-merge: merged');
      await deps
        .emit({
          organizationId,
          projectId,
          dailyRunId: c.dailyRunId,
          workflowRunId: c.workflowRunId,
          changesetId: c.changesetId,
          type: 'CHANGESET_MERGED',
          actor: { kind: 'system' },
          payload: { prNumber: c.prNumber, sha: result.sha },
        })
        .catch((err: unknown) =>
          log.warn(
            { projectId, prNumber: c.prNumber, err: (err as Error)?.message ?? err },
            'auto-merge: event failed',
          ),
        );
      // One merge per pass: the next PR's checks must re-run on the new base.
      break;
    } catch (err) {
      // 405 not mergeable, 409 head moved, network errors: try again next pass.
      log.info(
        {
          projectId,
          prNumber: c.prNumber,
          status: (err as { status?: number })?.status,
          err: (err as Error)?.message ?? err,
        },
        'auto-merge: merge failed',
      );
    }
  }
  // PRs that conflict with their base never get CI or a merge, and PRs
  // whose CI failed after their base moved stay red: update them
  // (branch-update.ts). A PR merged in this pass is closed now. An
  // update is a run, so none starts while runs are paused.
  if (deps.startBranchUpdate && store.listBranchUpdates && !target.paused) {
    const listBranchUpdates = store.listBranchUpdates.bind(store);
    const startBranchUpdate = deps.startBranchUpdate;
    try {
      out.updates = await startBranchUpdates({
        organizationId,
        projectId,
        repo: target.repo,
        mode: target.updateBranches ?? 'conflicting',
        // Unfinished work (a run ran out of turns) isn't updated: the
        // next run continuing the task brings the branch up to date.
        candidates: candidates.filter(
          (c) =>
            c.changesetId !== out.merged?.changesetId &&
            !c.approvals.some(
              (a) => a.resolvedAt == null && a.reason === UNFINISHED_APPROVAL_REASON,
            ),
        ),
        snapshots,
        deps: {
          logger: log,
          listAttempts: (ids) => listBranchUpdates(target, ids),
          mergeStateOf: vcs.getPullRequestMergeState
            ? (n) => vcs.getPullRequestMergeState!(target.repo, n)
            : undefined,
          compareWithBase: vcs.compareWithBranch
            ? (sha) => vcs.compareWithBranch!(target.repo, target.repo.defaultBranch, sha)
            : undefined,
          start: startBranchUpdate,
        },
      });
    } catch (err) {
      log.warn({ projectId, err: (err as Error)?.message ?? err }, 'branch update: pass failed');
    }
  }
  return out;
}
