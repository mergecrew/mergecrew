import type { Logger } from 'pino';
import { withSystem } from '@mergecrew/db';

/** Queue the orchestrator's issue sync listens on (`github.issues`). */
export const ISSUES_QUEUE = 'github.issues';

/** How often each project's issues are reconciled. */
export function issueReconcileIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const min = Number(env.WORKER_CRON_ISSUE_RECONCILE_MIN ?? 15);
  return (Number.isFinite(min) && min >= 1 ? min : 15) * 60_000;
}

interface QueueLike {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown>;
}

/**
 * Issues as the backlog: catch webhooks that never arrived. Every
 * interval, enqueue one `reconcile` job per project with an enabled
 * GitHub Issues tracker and an enabled connected GitHub repo. The
 * orchestrator makes one GitHub list call per job and no LLM calls.
 *
 * The job id is per project per interval slot, so a tick that runs more
 * than once in a slot (restart, short tick) doesn't enqueue twice.
 * Returns how many jobs were enqueued.
 */
export async function issueReconcileTick(opts: {
  queue: QueueLike;
  logger: Logger;
  now?: Date;
  intervalMs?: number;
}): Promise<number> {
  const intervalMs = opts.intervalMs ?? issueReconcileIntervalMs();
  const now = opts.now ?? new Date();
  const slot = Math.floor(now.getTime() / intervalMs);
  const targets = await withSystem((tx) =>
    tx.trackerTarget.findMany({
      where: {
        adapterId: 'github-issues',
        disabledAt: null,
        project: {
          deletedAt: null,
          archivedAt: null,
          connectedRepo: { is: { vcsProvider: 'github', disabledAt: null } },
        },
      },
      select: { organizationId: true, projectId: true },
    }),
  );
  for (const t of targets) {
    await opts.queue.add(
      'reconcile',
      { organizationId: t.organizationId, projectId: t.projectId },
      { jobId: `reconcile:${t.projectId}:${slot}`, removeOnComplete: 1000, removeOnFail: 1000 },
    );
  }
  if (targets.length > 0) opts.logger.debug({ projects: targets.length, slot }, 'issue-reconcile: enqueued');
  return targets.length;
}

/** True when this tick starts a new reconcile slot (one pass per interval). */
export function isNewSlot(last: number | null, now: Date, intervalMs: number): boolean {
  return last === null || Math.floor(now.getTime() / intervalMs) !== last;
}
