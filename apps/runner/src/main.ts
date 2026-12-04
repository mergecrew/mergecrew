// Must stay the first import: loads the entrypoint's environment
// handoff file before any other module reads process.env.
import './boot-env.js';
import { Worker, Queue, type Job } from 'bullmq';
import IORedis from 'ioredis';
import pino from 'pino';
import {
  Eventlog,
  RedisPubSub,
  fanoutToBullmq,
  RUN_CANCEL_CHANNEL,
  type RunCancelMessage,
} from '@mergecrew/eventlog';
import { withTenant } from '@mergecrew/db';
import { runStep } from './step.js';
import { CancellationCoordinator } from './cancellation.js';
import { startProbeServer } from './probe-server.js';
import { cleanupWorkspace, WORKSPACE_CLEANUP_QUEUE } from './workspace.js';
import {
  buildSandboxDriver,
  buildSandboxDriverAsync,
  DockerDriver,
  HttpSandboxDriver,
  resolveSandboxMode,
} from '@mergecrew/sandbox-driver';
import { withSystem } from '@mergecrew/db';
import { launchFargateAgent } from './fargate-byo-launcher.js';
import { isTrustedOrgId } from '@mergecrew/domain';
import { launchGithubActionsWorkflow } from './github-actions-launcher.js';
import { imageVariantError } from './image-variant.js';
import { sandboxLimitsFromEnv, type SandboxLimits } from './runner-config.js';
import {
  sandboxModeError,
  unsandboxedProductionOptIn,
  UNSANDBOXED_OPT_IN_ENV,
} from './sandbox-mode.js';
import { sandboxPolicyFromEnv, type SandboxPolicy } from './sandbox-policy-env.js';
import { stepCredentialClientFor, usesBrokeredSecrets } from './step-credentials.js';

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'runner' },
  ...(process.env.NODE_ENV !== 'production'
    ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
    : {}),
});

// Fail fast when the slim runner image (no build toolchain) is started
// with the process sandbox driver, which runs builds in this container.
// Before any connection is opened, so the container exits cleanly.
const imageError = imageVariantError(process.env);
if (imageError) {
  logger.fatal({ event: 'runner.image_variant_mismatch' }, imageError);
  // The dev pretty-print transport is async and may not flush before
  // exit; production logging writes synchronously.
  if (process.env.NODE_ENV !== 'production') process.stderr.write(`FATAL: ${imageError}\n`);
  process.exit(1);
}

// Production requires a container sandbox: the process driver runs
// build steps inside this process tree and is for local development.
const sandboxError = sandboxModeError(process.env);
if (sandboxError) {
  logger.fatal({ event: 'runner.sandbox_mode_refused' }, sandboxError);
  process.exit(1);
}
// Operator ceilings for sandbox containers (pids, timeouts, lifetime,
// disk, image registries). Validated here so a typo stops the runner.
let sandboxPolicy: SandboxPolicy;
try {
  sandboxPolicy = sandboxPolicyFromEnv(process.env);
} catch (err: any) {
  logger.fatal({ event: 'runner.sandbox_policy_invalid' }, err.message);
  if (process.env.NODE_ENV !== 'production') process.stderr.write(`FATAL: ${err.message}\n`);
  process.exit(1);
}
logger.info(
  {
    event: 'runner.sandbox_policy',
    ...sandboxPolicy.limits,
    maxLifetimeMs: sandboxPolicy.maxLifetimeMs,
    ...sandboxPolicy.disk,
    imageRegistries: sandboxPolicy.allowedImagePrefixes ?? '*',
  },
  'sandbox ceilings',
);

if (unsandboxedProductionOptIn(process.env)) {
  logger.warn(
    { event: 'runner.sandbox_mode_unsafe_opt_in', optIn: UNSANDBOXED_OPT_IN_ENV },
    `running the process sandbox in production because ${UNSANDBOXED_OPT_IN_ENV}=1; build steps are not isolated`,
  );
}

// Sandbox CPU / memory ceilings (#899). Validated here so a typo in
// RUNNER_SANDBOX_MAX_* stops the runner at boot instead of failing every step.
let sandboxLimits: SandboxLimits;
try {
  sandboxLimits = sandboxLimitsFromEnv(process.env);
} catch (err: any) {
  logger.fatal({ event: 'runner.sandbox_limits_invalid' }, err.message);
  if (process.env.NODE_ENV !== 'production') process.stderr.write(`FATAL: ${err.message}\n`);
  process.exit(1);
}
logger.info({ event: 'runner.sandbox_limits', ...sandboxLimits }, 'sandbox resource ceilings');

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
const conn = new IORedis(url, { maxRetriesPerRequest: null });
const pubsub = new RedisPubSub(url);
const fanoutQueue = new Queue('webhook.fanout', { connection: conn });
const eventlog = new Eventlog(pubsub, fanoutToBullmq(fanoutQueue));
const replyQueue = new Queue('orchestrator.step-reply', { connection: conn });

const concurrency = Number(process.env.RUNNER_CONCURRENCY ?? 4);

// Build the sandbox driver once at supervisor startup. RUNNER_SANDBOX
// selects it; unset means `docker` (per-run containers). `process` is
// for local development only (see sandbox-mode.ts). The driver is
// threaded through every step's SkillExecutionContext.
// Async path so the k8s driver can lazy-import `@kubernetes/client-node`
// (#577) — process + docker modes return synchronously and bypass the
// import. Promise resolution happens before the worker starts consuming.
const driverFactoryOpts = {
  mode: process.env.RUNNER_SANDBOX,
  defaultImage: process.env.RUNNER_DEFAULT_IMAGE,
  ociRuntime: process.env.RUNNER_OCI_RUNTIME,
  dockerBin: process.env.RUNNER_DOCKER_BIN,
  egressNetwork: process.env.RUNNER_EGRESS_NETWORK,
  dnsResolver: process.env.RUNNER_DNS_RESOLVER,
  limits: sandboxPolicy.limits,
  allowedImagePrefixes: sandboxPolicy.allowedImagePrefixes,
  maxLifetimeMs: sandboxPolicy.maxLifetimeMs,
  disk: sandboxPolicy.disk,
  k8sNamespace: process.env.RUNNER_K8S_NAMESPACE,
  k8sAuth: (process.env.RUNNER_K8S_AUTH === 'in-cluster' ? 'in-cluster' : 'default') as
    | 'default'
    | 'in-cluster',
  k8sDefaultImage: process.env.RUNNER_K8S_DEFAULT_IMAGE,
  fargateRegion: process.env.RUNNER_FARGATE_REGION,
  fargateCluster: process.env.RUNNER_FARGATE_CLUSTER,
  fargateTaskDefinition: process.env.RUNNER_FARGATE_TASK_DEFINITION,
  fargateSubnets: process.env.RUNNER_FARGATE_SUBNETS,
  fargateSecurityGroups: process.env.RUNNER_FARGATE_SG,
  fargateDefaultImage: process.env.RUNNER_FARGATE_DEFAULT_IMAGE,
  logger,
};
const needsAsync = /^(kubernetes|fargate)$/.test(resolveSandboxMode(process.env.RUNNER_SANDBOX));
const driverPromise: Promise<ReturnType<typeof buildSandboxDriver>> = needsAsync
  ? buildSandboxDriverAsync(driverFactoryOpts)
  : Promise.resolve(buildSandboxDriver(driverFactoryOpts));

// V1.3 cancellation propagation (#9). The API publishes on
// RUN_CANCEL_CHANNEL when a user cancels a run; we abort every in-flight
// step's AbortController, and the agent runtime returns a 'cancelled'
// outcome which the orchestrator translates into agent_step status.
const cancellation = new CancellationCoordinator();
let cancelUnsub: (() => Promise<void>) | undefined;
pubsub
  .subscribe<RunCancelMessage>(RUN_CANCEL_CHANNEL, (msg) => {
    if (!msg?.runId) return;
    const aborted = cancellation.cancelRun(msg.runId, msg.reason);
    if (aborted > 0) {
      logger.info(
        { runId: msg.runId, aborted, reason: msg.reason },
        'cancellation: aborted in-flight steps',
      );
    }
  })
  .then((unsub) => {
    cancelUnsub = unsub;
  })
  .catch((err) => {
    logger.error(
      { err: err?.message ?? err },
      'cancellation: failed to subscribe — cancel button will only stop newly-dispatched steps',
    );
  });

type RunnerStepJob = {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentRef: string;
  /**
   * V2.ag (ADR-0009). Selects the SandboxDriver shape per-step.
   *
   *   'local'           (default) — RUNNER_SANDBOX-selected host driver.
   *   'agent'           — HttpSandboxDriver against a BYO agent that
   *                       the user runs on their own machine. The
   *                       orchestrator LPUSHes a claim onto the
   *                       org's agent queue before enqueueing here.
   *   'fargate-byo'     — Same as 'agent' from the runStep view, but
   *                       the supervisor first launches an ECS task
   *                       in the user's AWS account that runs
   *                       `mergecrew/runner-agent` (#786).
   *   'github-actions'  — Same as 'agent' from the runStep view, but
   *                       the supervisor first calls
   *                       `workflow_dispatch` on the user's repo to
   *                       launch a one-shot agent inside a GHA
   *                       runner (#772).
   */
  executor?: 'local' | 'agent' | 'fargate-byo' | 'github-actions';
  /**
   * Step-scoped credential from the orchestrator (see @mergecrew/db
   * step-credential). Used for the API's credential endpoints and for
   * sandbox-op dispatch to a BYO agent.
   */
  stepCredential?: string;
};

async function handleStepJob(data: RunnerStepJob) {
  const executor = data.executor ?? 'local';
  const isRemoteAgent =
    executor === 'agent' || executor === 'fargate-byo' || executor === 'github-actions';
  let driver;
  let fargateTaskArn: string | undefined;
  if (executor === 'fargate-byo') {
    fargateTaskArn = await launchFargateForStep(data);
    driver = buildAgentDriverForStep(data.stepId, data.stepCredential);
  } else if (executor === 'github-actions') {
    await launchGithubActionsForStep(data);
    driver = buildAgentDriverForStep(data.stepId, data.stepCredential);
  } else if (executor === 'agent') {
    driver = buildAgentDriverForStep(data.stepId, data.stepCredential);
  } else {
    driver = await driverPromise;
  }
  try {
    const outcome = await runStep({
      ...data,
      // From runStep's perspective all three remote-agent paths are
      // identical (it talks to HttpSandboxDriver). The supervisor
      // wrinkles (ECS launch, GHA dispatch) happen above.
      executor: isRemoteAgent ? 'agent' : executor,
      eventlog,
      logger,
      cancellation,
      driver,
    });
    await replyQueue.add('reply', { ...data, outcome }, { removeOnComplete: 1000 });
    return outcome;
  } finally {
    if (isRemoteAgent) {
      // V2.ag: signal the BYO agent's sandbox-ops loop to exit
      // immediately. KEY MUST MATCH `opsKey()` in
      // apps/api/src/modules/runner-agent/sandbox-ops.service.ts.
      const SENTINEL = { opId: 'done', op: 'step-done', args: {} };
      await conn
        .lpush(`runner-agent:sandbox-ops:${data.stepId}`, JSON.stringify(SENTINEL))
        .catch((err: unknown) => {
          logger.warn(
            { stepId: data.stepId, err: err instanceof Error ? err.message : err },
            'step-done sentinel push failed — agent will exit on idle heuristic instead',
          );
        });
    }
    if (fargateTaskArn) {
      // Best-effort task-arn log only. The Fargate task exits when
      // the agent process inside it exits (the runner-agent loop
      // returns after step-done). We don't actively StopTask
      // because the agent's clean shutdown is the contract.
      logger.info(
        { stepId: data.stepId, taskArn: fargateTaskArn },
        'fargate-byo: step complete; ECS task will exit when agent does',
      );
    }
  }
}

async function launchGithubActionsForStep(data: RunnerStepJob): Promise<void> {
  const apiBaseUrl = (process.env.MERGECREW_API_BASE_URL ?? process.env.API_BASE_URL ?? '').trim();
  if (!apiBaseUrl) {
    throw new Error(
      'MERGECREW_API_BASE_URL is required on the supervisor to dispatch github-actions workflows',
    );
  }
  const profile = await withSystem((tx) =>
    tx.runnerProfile.findUnique({
      where: { organizationId: data.organizationId },
      select: {
        kind: true,
        githubRepoFullName: true,
        githubWorkflowFileName: true,
        githubTokenCiphertext: true,
        organization: { select: { slug: true } },
      },
    }),
  );
  if (!profile || profile.kind !== 'github_actions') {
    throw new Error(
      `github-actions: org ${data.organizationId} is not on the github_actions profile (got ${profile?.kind ?? 'none'})`,
    );
  }
  // Without KMS_MASTER_KEY here, the API decrypts the token for this step.
  const githubToken = usesBrokeredSecrets()
    ? (await stepCredentialClientFor(data.stepId, data.stepCredential)?.secrets())
        ?.githubActionsToken
    : undefined;
  if (
    !profile.githubRepoFullName ||
    !profile.githubWorkflowFileName ||
    !(githubToken ?? profile.githubTokenCiphertext)
  ) {
    throw new Error(
      'github-actions: profile is missing required fields (githubRepoFullName / githubWorkflowFileName / githubTokenCiphertext)',
    );
  }
  await launchGithubActionsWorkflow({
    organizationId: data.organizationId,
    organizationSlug: profile.organization.slug,
    stepId: data.stepId,
    runId: data.runId,
    profile: {
      githubRepoFullName: profile.githubRepoFullName,
      githubWorkflowFileName: profile.githubWorkflowFileName,
      githubTokenCiphertext: profile.githubTokenCiphertext ?? undefined,
      githubToken,
    },
    apiBaseUrl,
    logger,
  });
}

async function launchFargateForStep(data: RunnerStepJob): Promise<string> {
  // STS AssumeRole runs with the supervisor's own AWS credentials; only
  // trusted (operator) orgs may steer it at a role ARN.
  if (!isTrustedOrgId(data.organizationId)) {
    throw new Error(`fargate-byo: org ${data.organizationId} is not trusted; refusing to assume a tenant-supplied role`);
  }
  const apiBaseUrl = (process.env.MERGECREW_API_BASE_URL ?? process.env.API_BASE_URL ?? '').trim();
  if (!apiBaseUrl) {
    throw new Error(
      'MERGECREW_API_BASE_URL is required on the supervisor to launch fargate-byo tasks',
    );
  }
  // Look up the org's runner_profile so we know which AWS account
  // and ECS task to launch. The orchestrator already validated kind
  // = 'fargate_byo' at dispatch time; we read the per-kind config
  // here.
  const profile = await withSystem((tx) =>
    tx.runnerProfile.findUnique({
      where: { organizationId: data.organizationId },
      select: {
        kind: true,
        awsRoleArn: true,
        awsExternalId: true,
        awsRegion: true,
        fargateCluster: true,
        fargateTaskDefinition: true,
        fargateSubnets: true,
        fargateSecurityGroups: true,
        organization: { select: { slug: true } },
      },
    }),
  );
  if (!profile || profile.kind !== 'fargate_byo') {
    throw new Error(
      `fargate-byo: org ${data.organizationId} is not on the fargate_byo profile (got ${profile?.kind ?? 'none'})`,
    );
  }
  if (
    !profile.awsRoleArn ||
    !profile.awsExternalId ||
    !profile.awsRegion ||
    !profile.fargateCluster ||
    !profile.fargateTaskDefinition
  ) {
    throw new Error(
      'fargate-byo: profile is missing required AWS fields (awsRoleArn / awsExternalId / awsRegion / fargateCluster / fargateTaskDefinition)',
    );
  }
  const { taskArn } = await launchFargateAgent({
    organizationId: data.organizationId,
    organizationSlug: profile.organization.slug,
    stepId: data.stepId,
    runId: data.runId,
    profile: {
      awsRoleArn: profile.awsRoleArn,
      awsExternalId: profile.awsExternalId,
      awsRegion: profile.awsRegion,
      fargateCluster: profile.fargateCluster,
      fargateTaskDefinition: profile.fargateTaskDefinition,
      fargateSubnets: profile.fargateSubnets,
      fargateSecurityGroups: profile.fargateSecurityGroups,
    },
    apiBaseUrl,
    logger,
  });
  return taskArn;
}

function buildAgentDriverForStep(stepId: string, stepCredential?: string): HttpSandboxDriver {
  const baseUrl = (
    process.env.MERGECREW_INTERNAL_API_URL ??
    process.env.MERGECREW_API_BASE_URL ??
    process.env.API_BASE_URL ??
    ''
  ).trim();
  // The step's own credential (only valid for this step); the
  // deployment-wide internal token is the fallback for jobs without one.
  const authToken = (stepCredential ?? process.env.MERGECREW_INTERNAL_TOKEN ?? '').trim();
  if (!baseUrl) {
    throw new Error(
      'MERGECREW_API_BASE_URL (or API_BASE_URL) is required on the supervisor to drive agent-profile steps',
    );
  }
  if (!authToken) {
    throw new Error(
      'sandbox-op dispatch needs the step credential (set MERGECREW_STEP_CREDENTIAL_KEY on the orchestrator and API) or MERGECREW_INTERNAL_TOKEN',
    );
  }
  return new HttpSandboxDriver({ baseUrl, authToken, stepId });
}

// Consumes the V2.af `instance_builtin` profile queue (ADR-0005).
const worker = new Worker(
  'runner.step.instance',
  async (job: Job) => handleStepJob(job.data as RunnerStepJob),
  { connection: conn, concurrency, autorun: true },
);

// Legacy `runner.step` consumer — one-release bridge for deployments
// upgrading from before the V2.af rename. Drains any in-flight jobs
// from the pre-rename queue. Remove in the next minor release after
// confirming no production queues retain backlog under this name.
const legacyWorker = new Worker(
  'runner.step',
  async (job: Job) => {
    logger.warn(
      { stepId: (job.data as RunnerStepJob)?.stepId },
      'runner.step legacy queue job picked up — upgrading deployment? Remove the bridge worker after one release.',
    );
    return handleStepJob(job.data as RunnerStepJob);
  },
  { connection: conn, concurrency, autorun: true },
);

// Run-terminal workspace cleanup. The orchestrator (on done) and the API
// (on cancel) enqueue one job per terminated run; the handler rms the
// per-run workspace dir. Concurrency is intentionally low — these are
// rare events and a slow rm shouldn't starve the step worker.
const cleanupWorker = new Worker(
  WORKSPACE_CLEANUP_QUEUE,
  async (job: Job) => {
    const data = job.data as { runId: string };
    if (!data?.runId) return;
    await cleanupWorkspace({ runId: data.runId, logger });
  },
  { connection: conn, concurrency: 2, autorun: true },
);

worker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err: String(err?.message ?? err) }, 'step worker failed');
  // If runStep threw before reaching its terminal cleanup, the heartbeat
  // and status would be stuck mid-flight. Stamp a terminal heartbeatAt of
  // null so the orchestrator's sweeper doesn't keep "recovering" a step
  // that's already abandoned, and surface the error to operators via
  // the agent_steps row. Best-effort — DB outage during shutdown is OK,
  // the sweeper will eventually pick up.
  const data = job?.data as { organizationId?: string; stepId?: string } | undefined;
  if (data?.organizationId && data.stepId) {
    withTenant(data.organizationId, (tx) =>
      tx.agentStep.updateMany({
        where: { id: data.stepId, status: 'running' },
        data: {
          status: 'failed',
          finishedAt: new Date(),
          heartbeatAt: null,
          failureReason: `runner_threw: ${String(err?.message ?? err).slice(0, 500)}`,
        },
      }),
    ).catch((dbErr: any) =>
      logger.warn({ stepId: data.stepId, dbErr: dbErr?.message ?? dbErr }, 'failed to mark step as failed'),
    );
  }
});

const ORPHAN_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
let orphanSweepTimer: NodeJS.Timeout | undefined;

const probePort = Number(process.env.RUNNER_HEALTH_PORT ?? 9091);
const probeServer = startProbeServer({ port: probePort, redis: conn, logger });

driverPromise
  .then(async (d) => {
    // Orphan sandbox sweep (#831). If the previous supervisor crashed
    // mid-step, its sandbox containers are still around — remove our
    // labelled `mergecrew-*` containers that exited (or never started)
    // more than 1h ago; running ones are never touched. It warn-logs and
    // carries on when the Docker CLI fails. No-op for non-docker drivers.
    if (d instanceof DockerDriver) {
      await d.purgeOrphans().catch((err) =>
        logger.warn(
          { err: err?.message ?? err },
          'orphan sandbox sweep failed; continuing startup',
        ),
      );
      // Keep sweeping while the runner is up: finished sandboxes, and
      // ones still running past the lifetime bound (their supervisor is
      // gone).
      orphanSweepTimer = setInterval(() => {
        d.purgeOrphans().catch((err) =>
          logger.warn({ err: err?.message ?? err }, 'periodic orphan sandbox sweep failed'),
        );
      }, ORPHAN_SWEEP_INTERVAL_MS);
      orphanSweepTimer.unref();
    }
    logger.info({ concurrency, sandboxDriver: d.name }, 'runner started');
  })
  .catch((err) => {
    logger.error({ err: err?.message ?? err }, 'sandbox driver init failed; exiting');
    process.exit(1);
  });

async function shutdown() {
  logger.info('shutting down');
  if (cancelUnsub) {
    await cancelUnsub().catch(() => {});
  }
  probeServer.close();
  if (orphanSweepTimer) clearInterval(orphanSweepTimer);
  await Promise.all([
    worker.close(),
    legacyWorker.close(),
    cleanupWorker.close(),
    pubsub.close(),
    replyQueue.close(),
    fanoutQueue.close(),
    conn.quit(),
  ]);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
