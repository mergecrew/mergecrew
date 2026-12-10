import type { Logger } from 'pino';
import { withSystem } from '@mergecrew/db';

/** Job name the orchestrator handles on the `github.issues` queue. */
export const AUTO_MERGE_JOB = 'auto-merge';

/** How often opted-in projects get an auto-merge pass. */
export function autoMergeIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const min = Number(env.WORKER_CRON_AUTO_MERGE_MIN ?? 2);
  return (Number.isFinite(min) && min >= 1 ? min : 2) * 60_000;
}

interface QueueLike {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown>;
}

export interface AutoMergeProject {
  organizationId: string;
  projectId: string;
}

/**
 * Projects with `autoMergePullRequests` on, not deleted or archived, on an
 * enabled GitHub repo. Paused projects are included: a merge makes no model
 * calls, and the orchestrator starts no branch update runs for them.
 */
export async function listAutoMergeProjects(): Promise<AutoMergeProject[]> {
  const rows = await withSystem((tx) =>
    tx.project.findMany({
      where: {
        autoMergePullRequests: true,
        deletedAt: null,
        archivedAt: null,
        organization: { deletedAt: null },
        connectedRepo: { is: { vcsProvider: 'github', disabledAt: null } },
      },
      select: { organizationId: true, id: true },
    }),
  );
  return rows.map((r) => ({ organizationId: r.organizationId, projectId: r.id }));
}

/**
 * mergecrew merges its own pull requests: every interval, enqueue one
 * `auto-merge` job per opted-in project. The orchestrator reads the
 * project's open mergecrew PRs and merges at most one; no LLM calls.
 *
 * The job id is per project per interval slot, so a tick that runs more
 * than once in a slot doesn't enqueue twice. Returns how many jobs were
 * enqueued.
 */
export async function autoMergeTick(opts: {
  queue: QueueLike;
  logger: Logger;
  now?: Date;
  intervalMs?: number;
  listProjects?: () => Promise<AutoMergeProject[]>;
}): Promise<number> {
  const intervalMs = opts.intervalMs ?? autoMergeIntervalMs();
  const now = opts.now ?? new Date();
  const slot = Math.floor(now.getTime() / intervalMs);
  const projects = await (opts.listProjects ?? listAutoMergeProjects)();
  for (const p of projects) {
    await opts.queue.add(
      AUTO_MERGE_JOB,
      { organizationId: p.organizationId, projectId: p.projectId },
      { jobId: `auto-merge:${p.projectId}:${slot}`, removeOnComplete: 1000, removeOnFail: 1000 },
    );
  }
  if (projects.length > 0)
    opts.logger.debug({ projects: projects.length, slot }, 'auto-merge: enqueued');
  return projects.length;
}
