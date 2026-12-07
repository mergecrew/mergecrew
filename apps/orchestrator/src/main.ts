import { Queue, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import pino from 'pino';
import { Eventlog, RedisPubSub, fanoutToBullmq, type FanoutPayload } from '@mergecrew/eventlog';
import { Orchestrator } from './orchestrator.js';
import { deliverOutboundWebhook, type OutboundJob } from './outbound-webhook-worker.js';
import { handleFanout } from './webhook-fanout-worker.js';
import { HeartbeatSweeper } from './heartbeat-sweeper.js';
import { markTick, startObservabilityServer } from './observability.js';
import { withSystem } from '@mergecrew/db';
import { downgradeUntrustedBuiltinProfiles } from './runner-trust.js';
import { ISSUES_QUEUE, runReconcileJob } from './github-issue-sync.js';
import { syncRunIssueComments } from './issue-run-comments.js';
import { AUTO_MERGE_JOB, runAutoMergeJob } from './auto-merge.js';
import { APPROVAL_PR_SYNC_JOB, runApprovalPrSyncJob } from './approval-pr-sync.js';
import { STEP_QUEUE_EVENTS_MAX_LEN } from '@mergecrew/domain';

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'orchestrator' },
  ...(process.env.NODE_ENV !== 'production'
    ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
    : {}),
});

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
const conn = new IORedis(url, { maxRetriesPerRequest: null });
const pubsub = new RedisPubSub(url);
const fanoutQueue = new Queue('webhook.fanout', { connection: conn });
const outboundQueue = new Queue('webhook.outbound', { connection: conn });
const issuesQueue = new Queue(ISSUES_QUEUE, { connection: conn });
const eventlog = new Eventlog(pubsub, fanoutToBullmq(fanoutQueue));

const orchestrator = new Orchestrator({ connection: conn, eventlog, logger, pubsub });

// Wakers: when a step times out / rate limit elapses, jobs reappear here.
const dueWorker = new Worker(
  'run.due',
  async (job: Job) => orchestrator.handleRunDue(job.data),
  { connection: conn, concurrency: 4 },
);

const dispatchWorker = new Worker(
  'orchestrator.dispatch',
  async (job: Job) => orchestrator.handleDispatch(job.name, job.data),
  { connection: conn, concurrency: 8 },
);

const gateWorker = new Worker(
  'orchestrator.gate.resume',
  async (job: Job) => orchestrator.resumeGate(job.data),
  { connection: conn, concurrency: 4 },
);

const rateWorker = new Worker(
  'orchestrator.rate-limit.resume',
  async (job: Job) => orchestrator.resumeRateLimit(job.data),
  { connection: conn, concurrency: 4 },
);

const webhookWorker = new Worker(
  'webhook.inbound',
  async (job: Job) => orchestrator.handleWebhook(job.name, job.data),
  { connection: conn, concurrency: 8 },
);

// Issues as the backlog: worker-cron's periodic reconcile pass (one
// GitHub list call per project, no LLM calls) and the run ↔ issue
// claim label and comments (enqueued by the eventlog fanout). A run
// whose issue turns out to be closed or taken when it claims it is
// cancelled through the orchestrator. Also worker-cron's `auto-merge`
// pass for projects where mergecrew merges its own pull requests, and
// the `approval-pr-sync` pass that resolves approvals whose PR finished.
// Concurrency 1 keeps the GitHub traffic gentle and serializes a run's
// comment updates; webhooks are handled on webhook.inbound.
const issuesWorker = new Worker(
  ISSUES_QUEUE,
  async (job: Job) => {
    if (job.name === 'reconcile') return runReconcileJob(job.data, { logger, redis: conn });
    if (job.name === APPROVAL_PR_SYNC_JOB) return runApprovalPrSyncJob(job.data, { logger });
    if (job.name === AUTO_MERGE_JOB) {
      return runAutoMergeJob(job.data, {
        logger,
        emit: (e) => eventlog.emit(e),
        // Open PRs that conflict with their base get a branch update run.
        startBranchUpdate: (req) => orchestrator.startBranchUpdate(req),
      });
    }
    if (job.name === 'run-comments') {
      return syncRunIssueComments(job.data, { logger, cancelRun: (a) => orchestrator.cancelRunForReason(a) });
    }
    return null;
  },
  { connection: conn, concurrency: 1 },
);

const stepReplyWorker = new Worker(
  'orchestrator.step-reply',
  async (job: Job) => orchestrator.onStepReply(job.data),
  { connection: conn, concurrency: 16 },
);

// Org-cap deferred dispatches (V1.3, #9). When dispatchAgentStep finds the
// org at its concurrency cap it delays the dispatch onto this queue;
// processing here re-enters the dispatch path.
const orgCapWaitWorker = new Worker(
  'orchestrator.org-cap-wait',
  async (job: Job) => orchestrator.handleOrgCapWait(job.data),
  { connection: conn, concurrency: 4 },
);

const digestWorker = new Worker(
  'digest.dispatch',
  async (job: Job) => orchestrator.handleDigestDispatch(job.data),
  { connection: conn, concurrency: 4 },
);

const digestSlackWorker = new Worker(
  'digest.slack',
  async (job: Job) => orchestrator.handleSlackDigest(job.data),
  { connection: conn, concurrency: 2 },
);

const digestEmailWorker = new Worker(
  'digest.email',
  async (job: Job) => orchestrator.handleEmailDigest(job.data),
  { connection: conn, concurrency: 2 },
);

// Outbound webhook delivery (#141 / #142). BullMQ owns retries — the
// worker throws on non-2xx and the queue's exponential backoff fires.
// Backoff schedule: 1s, 4s, 16s, 1m, 5m, 30m, drop (after 6 attempts).
const outboundWebhookWorker = new Worker<OutboundJob>(
  'webhook.outbound',
  async (job) => deliverOutboundWebhook(job.data, logger, job.attemptsMade + 1),
  { connection: conn, concurrency: 8 },
);

// Eventlog fanout (#148): every persisted event lands here. Worker fetches
// matching webhooks and enqueues per-webhook delivery jobs onto outbound.
const fanoutWorker = new Worker<FanoutPayload>(
  'webhook.fanout',
  async (job) => handleFanout(job.data, outboundQueue, logger, issuesQueue),
  { connection: conn, concurrency: 4 },
);

// Heartbeat sweeper (#10 V1.4): re-dispatches steps whose runner stopped
// writing heartbeats. Targets the V2.af `runner.step.instance` queue
// (ADR-0005). The sweeper only re-dispatches steps that landed there
// originally — agent-profile steps are handled by the agent's own
// heartbeat path via the long-poll endpoint (lands in #766).
const runnerQueue = new Queue('runner.step.instance', {
  connection: conn,
  streams: { events: { maxLen: STEP_QUEUE_EVENTS_MAX_LEN } },
});
const sweeperIntervalMs = Number(process.env.ORCHESTRATOR_HEARTBEAT_SWEEPER_INTERVAL_MS ?? 30_000);
const heartbeatSweeper = new HeartbeatSweeper({
  runnerQueue,
  eventlog,
  logger,
  intervalMs: sweeperIntervalMs,
  staleAfterMs: Number(process.env.ORCHESTRATOR_HEARTBEAT_STALE_AFTER_MS ?? 90_000),
  maxAttempts: Number(process.env.ORCHESTRATOR_HEARTBEAT_MAX_ATTEMPTS ?? 3),
  onTick: markTick,
});
heartbeatSweeper.start();

// Observability HTTP server: /healthz + /metrics on its own port so the
// orchestrator stays free of an inbound HTTP listener for app traffic.
// The staleness threshold is 4× the sweeper interval; one missed tick
// shouldn't alarm.
const observabilityServer = startObservabilityServer({
  port: Number(process.env.ORCHESTRATOR_METRICS_PORT ?? 9090),
  redis: conn,
  queues: [
    'run.due',
    'runner.step.instance',
    'runner.step',
    'webhook.fanout',
    'webhook.outbound',
    'gate.wait',
    'rate.wait',
    'org-cap.wait',
    'digest',
  ],
  staleTickMs: sweeperIntervalMs * 4,
  logger,
});

// Built-in runner trust (ADR-0006) is keyed on org UUIDs; reset any
// `instance_builtin` profile (migration backfill, legacy slug trust) of
// an org that isn't in the allowlist. Dispatch re-checks regardless, so
// a failure here is logged rather than fatal.
void withSystem((tx) => downgradeUntrustedBuiltinProfiles(tx, logger)).catch((err) =>
  logger.error({ err: err?.message ?? err }, 'runner.trust: boot-time profile downgrade failed'),
);

logger.info('orchestrator started');

async function shutdown() {
  logger.info('shutting down');
  heartbeatSweeper.stop();
  await new Promise<void>((resolve) => observabilityServer.close(() => resolve()));
  await Promise.all([
    dueWorker.close(),
    dispatchWorker.close(),
    gateWorker.close(),
    rateWorker.close(),
    webhookWorker.close(),
    issuesWorker.close(),
    stepReplyWorker.close(),
    orgCapWaitWorker.close(),
    digestWorker.close(),
    digestSlackWorker.close(),
    digestEmailWorker.close(),
    outboundWebhookWorker.close(),
    fanoutWorker.close(),
    fanoutQueue.close(),
    outboundQueue.close(),
    issuesQueue.close(),
    runnerQueue.close(),
    pubsub.close(),
    conn.quit(),
  ]);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
