import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import pino from 'pino';
import { CronExpressionParser } from 'cron-parser';
import { withSystem, withTenant } from '@mergecrew/db';
import { Eventlog, RedisPubSub, fanoutToBullmq } from '@mergecrew/eventlog';
import { digestTick } from './digest-tick.js';
import { isSkipped, dateInTz } from './skip.js';
import { scheduleSkipLog, scheduledRunReadiness } from './schedule-readiness.js';
import { auditRetentionTick } from './audit-retention-tick.js';
import { stuckRunWatchdog } from './stuck-run-watchdog.js';
import { evalTick } from './eval-tick.js';
import { installPingTick } from './install-ping-tick.js';
import { metricsRollupTick } from './metrics-rollup-tick.js';
import { sloEvaluatorTick } from './slo-evaluator-tick.js';
import { startProbeServer } from './probe-server.js';
import { ISSUES_QUEUE, isNewSlot, issueReconcileIntervalMs, issueReconcileTick } from './issue-reconcile-tick.js';
import { autoMergeIntervalMs, autoMergeTick } from './auto-merge-tick.js';
import { approvalPrSyncIntervalMs, approvalPrSyncTick } from './approval-pr-sync-tick.js';

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'worker-cron' },
  ...(process.env.NODE_ENV !== 'production'
    ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
    : {}),
});

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
const conn = new IORedis(url, { maxRetriesPerRequest: null });
const queue = new Queue('run.due', { connection: conn });
const digestQueue = new Queue('digest.dispatch', { connection: conn });
const fanoutQueue = new Queue('webhook.fanout', { connection: conn });
const issuesQueue = new Queue(ISSUES_QUEUE, { connection: conn });
const pubsub = new RedisPubSub(url);
const eventlog = new Eventlog(pubsub, fanoutToBullmq(fanoutQueue));

const TICK_MS = Number(process.env.WORKER_CRON_TICK_MS ?? 60_000);
// A scheduled run doesn't start while the project's previous run is still
// going: overlapping runs branch from the same main and their PRs conflict.
// Runs scheduled longer ago than this no longer block (a stuck run must not
// stop the schedule for good).
const ACTIVE_RUN_WINDOW_MS = Number(process.env.WORKER_CRON_ACTIVE_RUN_WINDOW_MIN ?? 90) * 60_000;

async function tick() {
  // Pull the run pause state alongside the schedule (#625); the rest of
  // readiness (runner, LLM, repo, dev target, lifecycle) is checked per
  // due schedule below. Skipped schedules keep `lastFiredAt` ticking
  // but never enqueue.
  const schedules = await withSystem((tx) =>
    tx.schedule.findMany({
      where: { enabled: true },
      include: {
        project: {
          select: {
            runsPausedAt: true,
            runsPauseReason: true,
            organization: {
              select: { runsPausedAt: true, runsPauseReason: true },
            },
          },
        },
      },
    }),
  );
  const now = new Date();
  for (const s of schedules) {
    const last = s.lastFiredAt ?? new Date(now.getTime() - 60 * 86_400_000);
    let due = false;
    try {
      const it = CronExpressionParser.parse(s.cron, { tz: s.timezone, currentDate: last });
      const next = it.next().toDate();
      if (next <= now) due = true;
    } catch (e) {
      logger.warn({ scheduleId: s.id, err: String(e) }, 'invalid cron');
      continue;
    }
    if (!due) continue;

    // Operator kill switch (#625). Org-level pause beats project-level.
    // Bump lastSkippedAt so the UI's paused banner can say "your cron
    // ran but nothing happened, here's when" — same accounting as the
    // readiness branch below.
    const orgPausedAt = s.project?.organization?.runsPausedAt ?? null;
    const projectPausedAt = s.project?.runsPausedAt ?? null;
    if (orgPausedAt || projectPausedAt) {
      await withTenant(s.organizationId, (tx) =>
        tx.schedule.update({
          where: { id: s.id },
          data: { lastFiredAt: now, lastSkippedAt: now },
        }),
      );
      logger.info(
        {
          projectId: s.projectId,
          scope: orgPausedAt ? 'org' : 'project',
          pausedAt: (orgPausedAt ?? projectPausedAt)?.toISOString(),
          reason: orgPausedAt
            ? s.project?.organization?.runsPauseReason ?? null
            : s.project?.runsPauseReason ?? null,
        },
        'skipping run.due: runs paused',
      );
      continue;
    }

    // Readiness (#870): the same check as "Run now" and the project
    // status — the org's monthly spend limit (#888), runner profile (and
    // a checked-in runner when it needs one), a usable LLM provider,
    // repo, dev deploy target, lifecycle. A slot skipped for the spend
    // limit fires normally once the limit is raised, turned off, or
    // resets on the 1st (UTC).
    // A project that can't run is skipped here instead of getting a run
    // that fails at its first step. Bump lastFiredAt so "due" isn't
    // recomputed every tick, set lastSkippedAt so the UI can show "your
    // cron ran but nothing happened" (#246), and log the blockers.
    const readiness = await scheduledRunReadiness(s.organizationId, s.projectId);
    if (!readiness?.runnable) {
      await withTenant(s.organizationId, (tx) =>
        tx.schedule.update({
          where: { id: s.id },
          data: { lastFiredAt: now, lastSkippedAt: now },
        }),
      );
      const skip = scheduleSkipLog(s.projectId, readiness);
      logger.info(skip.fields, skip.msg);
      continue;
    }

    if (isSkipped(s.skipDates ?? [], s.timezone, now)) {
      // Bump lastFiredAt so the cron iterator doesn't think we're permanently
      // overdue — next firing will be tomorrow's normal cron occurrence.
      await withTenant(s.organizationId, (tx) =>
        tx.schedule.update({ where: { id: s.id }, data: { lastFiredAt: now } }),
      );
      logger.info(
        { projectId: s.projectId, today: dateInTz(now, s.timezone) },
        'skipping run.due: today is in schedule.skipDates',
      );
      continue;
    }

    // Leave lastFiredAt alone so the next tick retries and the run starts
    // as soon as the previous one finishes.
    const active = await withTenant(s.organizationId, (tx) =>
      tx.dailyRun.findFirst({
        where: {
          projectId: s.projectId,
          status: { in: ['pending', 'running', 'paused_rate_limit', 'paused_gate'] },
          scheduledAt: { gte: new Date(now.getTime() - ACTIVE_RUN_WINDOW_MS) },
        },
        select: { id: true },
      }),
    );
    if (active) {
      logger.debug({ projectId: s.projectId, activeRunId: active.id }, 'deferring run.due: previous run still active');
      continue;
    }

    await queue.add(
      'run.due',
      { organizationId: s.organizationId, projectId: s.projectId, manual: false },
      { removeOnComplete: 1000 },
    );
    await withTenant(s.organizationId, (tx) =>
      tx.schedule.update({
        where: { id: s.id },
        data: { lastFiredAt: now },
      }),
    );
    logger.info({ projectId: s.projectId }, 'enqueued run.due');
  }
}

const probePort = Number(process.env.WORKER_CRON_HEALTH_PORT ?? 9092);
const probeServer = startProbeServer({ port: probePort, redis: conn, logger });

async function shutdown() {
  probeServer.close();
  await queue.close();
  await digestQueue.close();
  await fanoutQueue.close();
  await issuesQueue.close();
  await pubsub.close();
  await conn.quit();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Audit-log retention runs once per UTC day. The TICK_MS loop just checks
// the marker; the actual prune is gated. In-process state — restarts
// re-run, which is harmless because deleteMany is idempotent.
let lastRetentionDay: string | null = null;
function maybeRunRetention(): void {
  const today = new Date().toISOString().slice(0, 10);
  if (lastRetentionDay === today) return;
  lastRetentionDay = today;
  auditRetentionTick({ logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'audit-retention-tick failed'),
  );
}

// Issues as the backlog: one reconcile pass per project per interval
// (default 15 min) to catch missed webhooks. GitHub list calls only.
const ISSUE_RECONCILE_MS = issueReconcileIntervalMs();
let lastIssueSlot: number | null = null;
function maybeReconcileIssues(): void {
  const now = new Date();
  if (!isNewSlot(lastIssueSlot, now, ISSUE_RECONCILE_MS)) return;
  lastIssueSlot = Math.floor(now.getTime() / ISSUE_RECONCILE_MS);
  issueReconcileTick({ queue: issuesQueue, logger, now, intervalMs: ISSUE_RECONCILE_MS }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'issue-reconcile-tick failed'),
  );
}

// mergecrew merges its own pull requests: one pass per opted-in project
// per interval (default 2 min), on the orchestrator's github.issues queue.
const AUTO_MERGE_MS = autoMergeIntervalMs();
let lastAutoMergeSlot: number | null = null;
function maybeAutoMerge(): void {
  const now = new Date();
  if (!isNewSlot(lastAutoMergeSlot, now, AUTO_MERGE_MS)) return;
  lastAutoMergeSlot = Math.floor(now.getTime() / AUTO_MERGE_MS);
  autoMergeTick({ queue: issuesQueue, logger, now, intervalMs: AUTO_MERGE_MS }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'auto-merge-tick failed'),
  );
}

// Approvals whose pull request was merged or closed on GitHub get
// resolved: one pass per project with such approvals per interval
// (default 10 min), on the orchestrator's github.issues queue.
const APPROVAL_PR_SYNC_MS = approvalPrSyncIntervalMs();
let lastApprovalPrSyncSlot: number | null = null;
function maybeSyncApprovalPrs(): void {
  const now = new Date();
  if (!isNewSlot(lastApprovalPrSyncSlot, now, APPROVAL_PR_SYNC_MS)) return;
  lastApprovalPrSyncSlot = Math.floor(now.getTime() / APPROVAL_PR_SYNC_MS);
  approvalPrSyncTick({ queue: issuesQueue, logger, now, intervalMs: APPROVAL_PR_SYNC_MS }).catch(
    (err) => logger.error({ err: String(err?.message ?? err) }, 'approval-pr-sync-tick failed'),
  );
}

logger.info({ tickMs: TICK_MS }, 'worker-cron started');
setInterval(() => {
  tick().catch((err) => logger.error({ err: String(err?.message ?? err) }, 'tick failed'));
  digestTick({ digestQueue, logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'digest-tick failed'),
  );
  stuckRunWatchdog({ eventlog, logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'stuck-run-watchdog failed'),
  );
  evalTick({ logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'eval-tick failed'),
  );
  installPingTick({ logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'install-ping-tick failed'),
  );
  metricsRollupTick({ logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'metrics-rollup-tick failed'),
  );
  sloEvaluatorTick({ eventlog, logger }).catch((err) =>
    logger.error({ err: String(err?.message ?? err) }, 'slo-evaluator-tick failed'),
  );
  maybeRunRetention();
  maybeReconcileIssues();
  maybeAutoMerge();
  maybeSyncApprovalPrs();
}, TICK_MS);
// First tick at startup
tick().catch((err) => logger.error({ err: String(err?.message ?? err) }, 'initial tick failed'));
digestTick({ digestQueue, logger }).catch((err) =>
  logger.error({ err: String(err?.message ?? err) }, 'initial digest-tick failed'),
);
stuckRunWatchdog({ eventlog, logger }).catch((err) =>
  logger.error({ err: String(err?.message ?? err) }, 'initial stuck-run-watchdog failed'),
);
evalTick({ logger }).catch((err) =>
  logger.error({ err: String(err?.message ?? err) }, 'initial eval-tick failed'),
);
installPingTick({ logger }).catch((err) =>
  logger.error({ err: String(err?.message ?? err) }, 'initial install-ping-tick failed'),
);
metricsRollupTick({ logger }).catch((err) =>
  logger.error({ err: String(err?.message ?? err) }, 'initial metrics-rollup-tick failed'),
);
sloEvaluatorTick({ eventlog, logger }).catch((err) =>
  logger.error({ err: String(err?.message ?? err) }, 'initial slo-evaluator-tick failed'),
);
maybeRunRetention();
maybeReconcileIssues();
maybeAutoMerge();
