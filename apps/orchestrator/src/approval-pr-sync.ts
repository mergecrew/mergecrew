import type { Logger } from 'pino';
import { withSystem, withTenant } from '@mergecrew/db';
import type { ConnectedRepoRef, PullRequestSnapshot } from '@mergecrew/adapters-vcs';
import { appProviderForOrg } from './github-issue-client.js';

/**
 * Approvals whose pull request was merged or closed outside the approval
 * flow (someone merged it on GitHub, or closed it) are resolved, so they
 * leave the inbox and the project page instead of waiting forever:
 *
 *   merged                → resolution `superseded_merged`
 *   closed without merge  → resolution `superseded_closed`
 *
 * `resolvedByUserId` stays null: no person decided. Readers treat any
 * resolution other than `approve` as "not approved" (auto-merge's
 * `approval_rejected`), which is right for a PR that is no longer open.
 *
 * Two triggers, both reading the PR's state from GitHub rather than from
 * a payload:
 *   - `handlePullRequestWebhook`: a `pull_request` `closed` webhook (when
 *     the App subscribes to pull request events) syncs that one PR.
 *   - `runApprovalPrSyncJob`: worker-cron's periodic pass for projects
 *     with open approvals on a pull request, to catch the rest.
 */

/** Job name on the `github.issues` queue. */
export const APPROVAL_PR_SYNC_JOB = 'approval-pr-sync';
export const APPROVAL_SUPERSEDED_MERGED = 'superseded_merged';
export const APPROVAL_SUPERSEDED_CLOSED = 'superseded_closed';

/** The resolution for an approval whose PR is in `state`; null while it's open. */
export function supersededResolution(state: PullRequestSnapshot['state']): string | null {
  if (state === 'merged') return APPROVAL_SUPERSEDED_MERGED;
  if (state === 'closed') return APPROVAL_SUPERSEDED_CLOSED;
  return null;
}

export interface ApprovalPrTarget {
  organizationId: string;
  projectId: string;
  repo: ConnectedRepoRef;
}

/** An open approval on a changeset that has a pull request. */
export interface OpenPrApproval {
  id: string;
  prNumber: number;
  prUrl: string | null;
}

/** Database reads and writes; Prisma in production, in-memory in tests. */
export interface ApprovalPrStore {
  loadTarget(organizationId: string, projectId: string): Promise<ApprovalPrTarget | null>;
  listOpen(target: ApprovalPrTarget, prNumbers?: number[]): Promise<OpenPrApproval[]>;
  /** Resolve these approvals if they're still open. Returns how many were. */
  resolve(target: ApprovalPrTarget, ids: string[], resolution: string, at: Date): Promise<number>;
}

/** The VCS call a sync makes. `GitHubProvider` implements it. */
export interface ApprovalPrVcs {
  getPullRequestSnapshots(
    repo: ConnectedRepoRef,
    prNumbers: number[],
  ): Promise<Map<number, PullRequestSnapshot>>;
}

export interface ApprovalPrSyncDeps {
  logger: Logger;
  store?: ApprovalPrStore;
  /** Null when the GitHub App isn't configured on this server. */
  vcsFor?: (organizationId: string) => ApprovalPrVcs | null;
  now?: Date;
}

/** Most open approvals one pass reads (oldest first). */
export const APPROVAL_PR_SYNC_MAX = 100;

/**
 * True when `prUrl` (if recorded) is a PR of `repoFullName`, so a PR
 * number from a repo the project used before isn't read against the
 * current one.
 */
export function prUrlInRepo(prUrl: string | null, repoFullName: string): boolean {
  if (!prUrl) return true;
  try {
    const path = new URL(prUrl).pathname.toLowerCase();
    return path.startsWith(`/${repoFullName.toLowerCase()}/pull/`);
  } catch {
    return false;
  }
}

export const prismaApprovalPrStore: ApprovalPrStore = {
  async loadTarget(organizationId, projectId) {
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findFirst({
        where: { id: projectId, organizationId, deletedAt: null },
        select: {
          connectedRepo: {
            select: {
              vcsProvider: true,
              installationId: true,
              repoId: true,
              repoFullName: true,
              defaultBranch: true,
              disabledAt: true,
            },
          },
        },
      }),
    );
    const repo = project?.connectedRepo;
    if (!repo || repo.disabledAt || repo.vcsProvider !== 'github') return null;
    return {
      organizationId,
      projectId,
      repo: {
        installationId: repo.installationId,
        repoId: repo.repoId ?? undefined,
        repoFullName: repo.repoFullName,
        defaultBranch: repo.defaultBranch,
      },
    };
  },

  async listOpen(target, prNumbers) {
    const { organizationId, projectId } = target;
    const rows = await withTenant(organizationId, (tx) =>
      tx.approvalRequest.findMany({
        where: {
          organizationId,
          projectId,
          resolvedAt: null,
          changeset: {
            is: {
              organizationId,
              prNumber: prNumbers ? { in: prNumbers } : { not: null },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: APPROVAL_PR_SYNC_MAX,
        select: { id: true, changeset: { select: { prNumber: true, prUrl: true } } },
      }),
    );
    const out: OpenPrApproval[] = [];
    for (const r of rows) {
      const n = r.changeset?.prNumber;
      if (typeof n === 'number')
        out.push({ id: r.id, prNumber: n, prUrl: r.changeset?.prUrl ?? null });
    }
    return out;
  },

  async resolve(target, ids, resolution, at) {
    if (ids.length === 0) return 0;
    const res = await withTenant(target.organizationId, (tx) =>
      tx.approvalRequest.updateMany({
        // `resolvedAt: null` keeps a person's decision made meanwhile.
        where: {
          id: { in: ids },
          organizationId: target.organizationId,
          projectId: target.projectId,
          resolvedAt: null,
        },
        data: { resolvedAt: at, resolvedByUserId: null, resolution },
      }),
    );
    return res.count;
  },
};

/**
 * Resolve the project's open approvals whose pull request is merged or
 * closed. `prNumbers` limits the pass to those PRs (a webhook names one).
 * Returns how many approvals were resolved, by resolution.
 */
export async function syncApprovalPrs(
  organizationId: string,
  projectId: string,
  deps: ApprovalPrSyncDeps,
  prNumbers?: number[],
): Promise<{ merged: number; closed: number }> {
  const out = { merged: 0, closed: 0 };
  const store = deps.store ?? prismaApprovalPrStore;
  const target = await store.loadTarget(organizationId, projectId);
  if (!target) return out;
  const open = (await store.listOpen(target, prNumbers)).filter((a) =>
    prUrlInRepo(a.prUrl, target.repo.repoFullName),
  );
  // No open approval on a PR: no GitHub call.
  if (open.length === 0) return out;
  const vcs = (deps.vcsFor ?? appProviderForOrg)(organizationId);
  if (!vcs) return out;
  const snapshots = await vcs.getPullRequestSnapshots(
    target.repo,
    open.map((a) => a.prNumber),
  );
  const byResolution = new Map<string, string[]>();
  for (const a of open) {
    const pr = snapshots.get(a.prNumber);
    // A PR GitHub didn't return (deleted, no access) stays as it is.
    const resolution = pr ? supersededResolution(pr.state) : null;
    if (!resolution) continue;
    byResolution.set(resolution, [...(byResolution.get(resolution) ?? []), a.id]);
  }
  const at = deps.now ?? new Date();
  for (const [resolution, ids] of byResolution) {
    const n = await store.resolve(target, ids, resolution, at);
    if (resolution === APPROVAL_SUPERSEDED_MERGED) out.merged += n;
    else out.closed += n;
  }
  if (out.merged + out.closed > 0) {
    deps.logger.info({ projectId, ...out }, 'approval-pr-sync: resolved approvals of finished PRs');
  }
  return out;
}

/** worker-cron's `approval-pr-sync` job for one project. Never throws. */
export async function runApprovalPrSyncJob(
  data: { organizationId?: string; projectId?: string },
  deps: ApprovalPrSyncDeps,
): Promise<{ merged: number; closed: number } | null> {
  const { organizationId, projectId } = data;
  if (!organizationId || !projectId) return null;
  try {
    return await syncApprovalPrs(organizationId, projectId, deps);
  } catch (err) {
    deps.logger.warn(
      { projectId, err: (err as Error)?.message ?? err },
      'approval-pr-sync: pass failed',
    );
    return null;
  }
}

interface PullRequestWebhookPayload {
  action?: string;
  pull_request?: { number?: unknown };
  installation?: { id?: unknown };
  repository?: { id?: unknown };
}

/** Projects connected to the webhook's repository (installation + repo id). */
async function routePullRequestWebhook(
  p: PullRequestWebhookPayload,
): Promise<Array<{ organizationId: string; projectId: string }>> {
  const installationId = p.installation?.id != null ? String(p.installation.id) : '';
  const repoId = p.repository?.id != null ? String(p.repository.id) : '';
  if (!/^\d+$/.test(installationId) || !/^\d+$/.test(repoId)) return [];
  return withSystem((tx) =>
    tx.connectedRepo.findMany({
      where: { vcsProvider: 'github', installationId, repoId, disabledAt: null },
      select: { organizationId: true, projectId: true },
    }),
  );
}

/**
 * A `pull_request` webhook: when a PR closes (merged or not), resolve the
 * open approvals on it. The PR's state is re-read from GitHub. Never throws.
 */
export async function handlePullRequestWebhook(
  payload: unknown,
  deps: ApprovalPrSyncDeps & {
    route?: (
      p: PullRequestWebhookPayload,
    ) => Promise<Array<{ organizationId: string; projectId: string }>>;
  },
): Promise<{ merged: number; closed: number }> {
  const out = { merged: 0, closed: 0 };
  const p = (payload ?? {}) as PullRequestWebhookPayload;
  const number = Number(p.pull_request?.number);
  if (p.action !== 'closed' || !Number.isSafeInteger(number) || number <= 0) return out;
  try {
    const targets = await (deps.route ?? routePullRequestWebhook)(p);
    for (const t of targets) {
      const r = await syncApprovalPrs(t.organizationId, t.projectId, deps, [number]);
      out.merged += r.merged;
      out.closed += r.closed;
    }
  } catch (err) {
    deps.logger.warn(
      { prNumber: number, err: (err as Error)?.message ?? err },
      'approval-pr-sync: pull_request webhook failed',
    );
  }
  return out;
}
