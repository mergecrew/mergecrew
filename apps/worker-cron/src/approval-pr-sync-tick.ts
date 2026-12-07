import type { Logger } from 'pino';
import { withSystem } from '@mergecrew/db';

/** Job name the orchestrator handles on the `github.issues` queue. */
export const APPROVAL_PR_SYNC_JOB = 'approval-pr-sync';

/** How often projects with open approvals on a PR get a pass. */
export function approvalPrSyncIntervalMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const min = Number(env.WORKER_CRON_APPROVAL_PR_SYNC_MIN ?? 10);
  return (Number.isFinite(min) && min >= 1 ? min : 10) * 60_000;
}

interface QueueLike {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown>;
}

export interface ApprovalPrSyncProject {
  organizationId: string;
  projectId: string;
}

/**
 * Projects (not deleted, on an enabled GitHub repo) with at least one
 * open approval on a changeset that has a pull request.
 */
export async function listApprovalPrSyncProjects(): Promise<ApprovalPrSyncProject[]> {
  const rows = await withSystem((tx) =>
    tx.approvalRequest.findMany({
      where: {
        resolvedAt: null,
        changeset: { is: { prNumber: { not: null } } },
        project: {
          deletedAt: null,
          connectedRepo: { is: { vcsProvider: 'github', disabledAt: null } },
        },
      },
      distinct: ['projectId'],
      select: { organizationId: true, projectId: true },
    }),
  );
  return rows.map((r) => ({ organizationId: r.organizationId, projectId: r.projectId }));
}

/**
 * Approvals whose pull request was merged or closed on GitHub are
 * resolved: every interval, enqueue one `approval-pr-sync` job per
 * project that has open approvals on a PR. The orchestrator reads those
 * PRs' states (one GitHub call per project) and resolves the finished
 * ones. Catches what the `pull_request` webhook misses.
 *
 * The job id is per project per interval slot. Returns how many jobs
 * were enqueued.
 */
export async function approvalPrSyncTick(opts: {
  queue: QueueLike;
  logger: Logger;
  now?: Date;
  intervalMs?: number;
  listProjects?: () => Promise<ApprovalPrSyncProject[]>;
}): Promise<number> {
  const intervalMs = opts.intervalMs ?? approvalPrSyncIntervalMs();
  const now = opts.now ?? new Date();
  const slot = Math.floor(now.getTime() / intervalMs);
  const projects = await (opts.listProjects ?? listApprovalPrSyncProjects)();
  for (const p of projects) {
    await opts.queue.add(
      APPROVAL_PR_SYNC_JOB,
      { organizationId: p.organizationId, projectId: p.projectId },
      {
        jobId: `${APPROVAL_PR_SYNC_JOB}:${p.projectId}:${slot}`,
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    );
  }
  if (projects.length > 0)
    opts.logger.debug({ projects: projects.length, slot }, 'approval-pr-sync: enqueued');
  return projects.length;
}
