import type { Logger } from 'pino';
import { withSystem, withTenant } from '@mergecrew/db';
import type { Eventlog } from '@mergecrew/eventlog';

/**
 * Default thresholds. Overridable via env so dogfood can tune them without
 * a redeploy. Anything past STUCK_RUN_RUNNING_MS in `running` or past
 * STUCK_RUN_PAUSED_OVERDUE_MS past a missed `wake_at` is hard-failed with
 * `reason: 'stuck_watchdog'` so an operator can grep the audit log.
 */
const STUCK_RUN_RUNNING_MS = Number(process.env.STUCK_RUN_RUNNING_MS ?? 2 * 60 * 60 * 1000);
const STUCK_RUN_PAUSED_OVERDUE_MS = Number(
  process.env.STUCK_RUN_PAUSED_OVERDUE_MS ?? 60 * 60 * 1000,
);

export async function stuckRunWatchdog(deps: { eventlog: Eventlog; logger: Logger; now?: Date }): Promise<void> {
  const { logger, eventlog } = deps;
  const now = deps.now ?? new Date();
  const runningCutoff = new Date(now.getTime() - STUCK_RUN_RUNNING_MS);
  const pausedCutoff = new Date(now.getTime() - STUCK_RUN_PAUSED_OVERDUE_MS);

  // 1. Long-running runs (no progress, status still `running`).
  const stuckRunning = await withSystem((tx) =>
    tx.dailyRun.findMany({
      where: { status: 'running', startedAt: { lt: runningCutoff } },
      select: { id: true, organizationId: true, projectId: true, startedAt: true },
    }),
  );
  for (const r of stuckRunning) {
    await failStuck(r, 'running_too_long', { logger, eventlog, now });
  }

  // 2. Paused-on-rate-limit runs whose wake-up was missed (BullMQ delayed
  // job fired but the orchestrator didn't transition state). Pick the most
  // recent unresumed pause per run.
  const overduePauses = await withSystem((tx) =>
    tx.runPause.findMany({
      where: {
        kind: 'rate_limit',
        resumedAt: null,
        wakeAt: { not: null, lt: pausedCutoff },
      },
      include: {
        dailyRun: { select: { id: true, organizationId: true, projectId: true, status: true } },
      },
    }),
  );
  for (const p of overduePauses) {
    if (p.dailyRun.status !== 'paused_rate_limit') continue;
    await failStuck(
      {
        id: p.dailyRun.id,
        organizationId: p.dailyRun.organizationId,
        projectId: p.dailyRun.projectId,
        startedAt: p.pausedAt,
      },
      'paused_rate_limit_overdue',
      { logger, eventlog, now },
    );
  }
}

async function failStuck(
  run: { id: string; organizationId: string; projectId: string; startedAt: Date | null },
  detail: string,
  ctx: { eventlog: Eventlog; logger: Logger; now: Date },
): Promise<void> {
  try {
    await withTenant(run.organizationId, (tx) =>
      tx.dailyRun.update({
        where: { id: run.id },
        data: { status: 'failed', finishedAt: ctx.now },
      }),
    );
    await ctx.eventlog.emit({
      organizationId: run.organizationId,
      projectId: run.projectId,
      dailyRunId: run.id,
      type: 'RUN_FAILED',
      actor: { kind: 'system' },
      payload: { reason: 'stuck_watchdog', detail },
    });
    ctx.logger.warn(
      { runId: run.id, projectId: run.projectId, detail, startedAt: run.startedAt?.toISOString() },
      'stuck-run-watchdog: failed run',
    );
    await cancelWaitingBatchRuns(run, ctx);
  } catch (err) {
    ctx.logger.error(
      { runId: run.id, err: (err as Error)?.message ?? String(err) },
      'stuck-run-watchdog: fail update threw',
    );
  }
}

/**
 * Runs started together with "Run now" run one after another, each
 * started when the one before it ends through the orchestrator. A run
 * failed here never goes back through it, so the runs still waiting
 * behind it are cancelled: left pending they would never start and
 * would hold off scheduled runs for the project.
 */
async function cancelWaitingBatchRuns(
  run: { id: string; organizationId: string; projectId: string },
  ctx: { eventlog: Eventlog; now: Date },
): Promise<void> {
  const row = await withTenant(run.organizationId, (tx) =>
    tx.dailyRun.findUnique({ where: { id: run.id }, select: { metadata: true } }),
  );
  // `metadata.batch.id`, see runBatchOf in @mergecrew/domain.
  const batchId = (row?.metadata as { batch?: { id?: unknown } } | null)?.batch?.id;
  if (typeof batchId !== 'string') return;
  const waiting = await withTenant(run.organizationId, (tx) =>
    tx.dailyRun.findMany({
      where: { projectId: run.projectId, status: 'pending', metadata: { path: ['batch', 'id'], equals: batchId } },
      select: { id: true, metadata: true },
    }),
  );
  for (const w of waiting) {
    await withTenant(run.organizationId, (tx) =>
      tx.dailyRun.updateMany({
        where: { id: w.id, status: 'pending' },
        data: {
          status: 'cancelled',
          finishedAt: ctx.now,
          metadata: { ...((w.metadata ?? {}) as Record<string, unknown>), cancelReason: 'batch_stopped' } as any,
        },
      }),
    );
    await ctx.eventlog.emit({
      organizationId: run.organizationId,
      projectId: run.projectId,
      dailyRunId: w.id,
      type: 'RUN_CANCELLED',
      actor: { kind: 'system' },
      payload: { reason: 'batch_stopped' },
    });
  }
}
