// Must stay the first import: loads the entrypoint's environment
// handoff file before any other module reads process.env.
import './boot-env.js';
import { DelayedError, Worker, Queue, type Job } from 'bullmq';
import IORedis from 'ioredis';
import pino from 'pino';
import {
  Eventlog,
  RedisPubSub,
  fanoutToBullmq,
  RUN_CANCEL_CHANNEL,
  type RunCancelMessage,
} from '@mergecrew/eventlog';
import {
  StepSupersededError,
  dispatchGeneration,
  updateStepIfCurrent,
  withTenant,
  type StepDispatch,
} from '@mergecrew/db';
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
  sandboxEgressFromEnv,
  type SandboxDriver,
  type SandboxEgressSettings,
} from '@mergecrew/sandbox-driver';
import { withSystem } from '@mergecrew/db';
import { launchFargateAgent } from './fargate-byo-launcher.js';
import { isTrustedOrgId, STEP_JOB_RETENTION, STEP_QUEUE_EVENTS_MAX_LEN } from '@mergecrew/domain';
import { launchGithubActionsWorkflow } from './github-actions-launcher.js';
import {
  clearDispatchToken,
  registerDispatchToken,
  remoteStepMaxMs,
  revokeStepAgent,
} from './agent-tokens.js';
import { OrgSlots, orgSlotLimits } from './org-slots.js';
import { withStepDeadline } from './cancellation.js';
import { imageVariantError } from './image-variant.js';
import { sandboxLimitsFromEnv, type SandboxLimits } from './runner-config.js';
import {
  sandboxModeError,
  unsandboxedProductionOptIn,
  UNSANDBOXED_OPT_IN_ENV,
} from './sandbox-mode.js';
import { sandboxPolicyFromEnv, type SandboxPolicy } from './sandbox-policy-env.js';
import {
  stepCredentialClientFor,
  usesBrokeredSecrets,
  type StepCredentialClient,
} from './step-credentials.js';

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
// The kubernetes and fargate drivers are refused in every environment
// until their sandboxes get the repository checkout.
const sandboxError = sandboxModeError(process.env);
if (sandboxError) {
  logger.fatal({ event: 'runner.sandbox_mode_refused' }, sandboxError);
  if (process.env.NODE_ENV !== 'production') process.stderr.write(`FATAL: ${sandboxError}\n`);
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

// Sandbox egress (docs/runners.md#network-egress): the egress proxy
// when RUNNER_SANDBOX_NETWORK + RUNNER_EGRESS_PROXY_SECRET are set, the
// deprecated RUNNER_EGRESS_NETWORK, or none. Validated here so a bad
// value stops the runner at boot.
let sandboxEgress: SandboxEgressSettings;
try {
  sandboxEgress = sandboxEgressFromEnv(process.env);
} catch (err: any) {
  logger.fatal({ event: 'runner.sandbox_egress_invalid' }, err.message);
  if (process.env.NODE_ENV !== 'production') process.stderr.write(`FATAL: ${err.message}\n`);
  process.exit(1);
}
for (const note of sandboxEgress.notes) {
  logger.warn({ event: 'runner.sandbox_egress_setting' }, note);
}
logger.info(
  {
    event: 'runner.sandbox_egress',
    mode: sandboxEgress.mode,
    network: sandboxEgress.mode === 'off' ? 'none' : sandboxEgress.network,
    proxyUrl: sandboxEgress.mode === 'proxy' ? sandboxEgress.proxyUrl : undefined,
  },
  sandboxEgress.mode === 'proxy'
    ? 'sandbox egress: through the egress proxy (package registries + runner.egress.allow)'
    : sandboxEgress.mode === 'network'
      ? 'sandbox egress: deprecated egress network'
      : 'sandbox egress: off (sandboxes run with --network none)',
);

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
const conn = new IORedis(url, { maxRetriesPerRequest: null });
const pubsub = new RedisPubSub(url);
const fanoutQueue = new Queue('webhook.fanout', { connection: conn });
const eventlog = new Eventlog(pubsub, fanoutToBullmq(fanoutQueue));
const replyQueue = new Queue('orchestrator.step-reply', {
  connection: conn,
  streams: { events: { maxLen: STEP_QUEUE_EVENTS_MAX_LEN } },
});

const concurrency = Number(process.env.RUNNER_CONCURRENCY ?? 4);
// Per-org fairness for steps on bring-your-own runners (see org-slots.ts).
const slotLimits = orgSlotLimits(concurrency);
const orgSlots = new OrgSlots(slotLimits);
const SLOT_RETRY_MS = Number(process.env.RUNNER_SLOT_RETRY_MS ?? 5_000);

// Build the sandbox driver once at supervisor startup. RUNNER_SANDBOX
// selects it; unset means `docker` (per-run containers). `process` is
// for local development only (see sandbox-mode.ts). The driver is
// threaded through every step's SkillExecutionContext.
// Async path so the k8s driver can lazy-import `@kubernetes/client-node`
// (#577) — process + docker modes return synchronously and bypass the
// import. Promise resolution happens before the worker starts consuming.
// (kubernetes and fargate are refused above for now.)
const driverFactoryOpts = {
  mode: process.env.RUNNER_SANDBOX,
  defaultImage: process.env.RUNNER_DEFAULT_IMAGE,
  ociRuntime: process.env.RUNNER_OCI_RUNTIME,
  dockerBin: process.env.RUNNER_DOCKER_BIN,
  egressProxy:
    sandboxEgress.mode === 'proxy'
      ? {
          network: sandboxEgress.network,
          proxyUrl: sandboxEgress.proxyUrl,
          secret: sandboxEgress.secret,
        }
      : undefined,
  egressNetwork: sandboxEgress.mode === 'network' ? sandboxEgress.network : undefined,
  dnsResolver: sandboxEgress.mode === 'network' ? sandboxEgress.dnsResolver : undefined,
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
  /**
   * The step's `credential_generation` for this dispatch. Every write the
   * runner makes about the step is conditional on it still being current
   * (see @mergecrew/db step-dispatch), so once the step is dispatched
   * again this runner can no longer change it. Older jobs carry it in
   * `stepCredential` only (`dispatchGeneration`).
   */
  credentialGeneration?: number;
};

async function handleStepJob(data: RunnerStepJob) {
  try {
    return await handleStepJobInner(data);
  } catch (err) {
    // The step was dispatched again while this job ran: the new dispatch
    // owns it, so this job ends quietly (no reply, no failure write).
    if (err instanceof StepSupersededError) {
      logger.warn(
        { stepId: data.stepId, generation: err.generation },
        'step dispatched again; this job stopped without changing the step',
      );
      return { kind: 'superseded' as const };
    }
    throw err;
  }
}

async function handleStepJobInner(data: RunnerStepJob) {
  const executor = data.executor ?? 'local';
  const dispatch: StepDispatch = { stepId: data.stepId, generation: dispatchGeneration(data) };
  const isRemoteAgent =
    executor === 'agent' || executor === 'fargate-byo' || executor === 'github-actions';
  let driver: SandboxDriver | undefined;
  let fargateTaskArn: string | undefined;
  // Per-step agent credential minted by the launchers; revoked below as
  // soon as the step ends, whatever the outcome.
  let stepAgentId: string | undefined;
  // One client per job: it fetches the step's secrets from the API once,
  // and both the GitHub Actions launcher and runStep read them from it.
  const credentialClient = stepCredentialClientFor(data.stepId, data.stepCredential);
  if (executor === 'fargate-byo') {
    const launched = await launchFargateForStep(data);
    fargateTaskArn = launched.taskArn;
    stepAgentId = launched.agentId;
  } else if (executor === 'github-actions') {
    stepAgentId = (await launchGithubActionsForStep(data, credentialClient)).agentId;
  } else if (executor === 'local') {
    driver = await driverPromise;
  }
  try {
    if (isRemoteAgent) {
      const dispatchToken = await registerDispatchToken(data.organizationId, dispatch);
      driver = buildAgentDriverForStep(data.stepId, dispatchToken, data.stepCredential);
    }
    if (!driver) throw new Error(`unknown executor: ${executor}`);
    const outcome = await runStep({
      ...data,
      credentialGeneration: dispatch.generation,
      credentialClient,
      // From runStep's perspective all three remote-agent paths are
      // identical (it talks to HttpSandboxDriver). The supervisor
      // wrinkles (ECS launch, GHA dispatch) happen above.
      executor: isRemoteAgent ? 'agent' : executor,
      eventlog,
      logger,
      // Steps on bring-your-own runners get a wall-clock budget
      // (RUNNER_REMOTE_STEP_MAX_MS); past it the step is aborted like a
      // cancellation and its slot freed.
      cancellation: isRemoteAgent
        ? withStepDeadline(cancellation, remoteStepMaxMs())
        : cancellation,
      driver,
    });
    // The transcript is already in the transcript store; the reply and the
    // job's return value only carry what the orchestrator reads, so Redis
    // doesn't hold every conversation twice.
    const reply = withoutTranscript(outcome);
    await replyQueue.add(
      'reply',
      { ...data, credentialGeneration: dispatch.generation, outcome: reply },
      STEP_JOB_RETENTION,
    );
    return reply;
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
    if (isRemoteAgent) {
      await clearDispatchToken(data.organizationId, dispatch).catch((err: unknown) => {
        logger.warn(
          { stepId: data.stepId, err: err instanceof Error ? err.message : err },
          'dispatch token clear failed; it still expires with the step budget',
        );
      });
    }
    if (stepAgentId) {
      await revokeStepAgent(stepAgentId).catch((err: unknown) => {
        logger.warn(
          { stepId: data.stepId, err: err instanceof Error ? err.message : err },
          'per-step agent revoke failed; the token still expires with the step budget',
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

async function launchGithubActionsForStep(
  data: RunnerStepJob,
  credentialClient: StepCredentialClient | undefined,
): Promise<{ agentId: string }> {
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
    ? (await credentialClient?.secrets())?.githubActionsToken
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
  return launchGithubActionsWorkflow({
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

async function launchFargateForStep(
  data: RunnerStepJob,
): Promise<{ taskArn: string; agentId: string }> {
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
  return launchFargateAgent({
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
}

function buildAgentDriverForStep(
  stepId: string,
  dispatchToken: string,
  stepCredential?: string,
): HttpSandboxDriver {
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
  return new HttpSandboxDriver({ baseUrl, authToken, dispatchToken, stepId });
}

// Consumes the V2.af `instance_builtin` profile queue (ADR-0005).
/**
 * Runs a step job, or puts it back with a short delay when it is a BYO
 * step and its org (or all BYO steps together) is at its slot limit, so
 * other orgs' steps take the slot meanwhile. Moving to delayed doesn't
 * use up an attempt.
 */
async function processStepJob(job: Job, token: string | undefined) {
  const data = job.data as RunnerStepJob;
  const executor = data.executor ?? 'local';
  if (executor === 'local') return handleStepJob(data);
  const release = orgSlots.tryAcquire(data.organizationId);
  if (!release) {
    const delay = SLOT_RETRY_MS + Math.floor(Math.random() * 1_000);
    logger.info(
      {
        stepId: data.stepId,
        organizationId: data.organizationId,
        held: orgSlots.held(data.organizationId),
        delay,
      },
      'org-slots: BYO step slot limit reached; retrying shortly',
    );
    await job.moveToDelayed(Date.now() + delay, token);
    throw new DelayedError();
  }
  try {
    return await handleStepJob(data);
  } finally {
    release();
  }
}

const worker = new Worker(
  'runner.step.instance',
  async (job: Job, token?: string) => processStepJob(job, token),
  { connection: conn, concurrency, autorun: true },
);

// Legacy `runner.step` consumer — one-release bridge for deployments
// upgrading from before the V2.af rename. Drains any in-flight jobs
// from the pre-rename queue. Remove in the next minor release after
// confirming no production queues retain backlog under this name.
const legacyWorker = new Worker(
  'runner.step',
  async (job: Job, token?: string) => {
    logger.warn(
      { stepId: (job.data as RunnerStepJob)?.stepId },
      'runner.step legacy queue job picked up — upgrading deployment? Remove the bridge worker after one release.',
    );
    return processStepJob(job, token);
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
  // Only while this job's dispatch is still the step's current one: a
  // job whose step was dispatched again must not fail the new dispatch.
  const data = job?.data as RunnerStepJob | undefined;
  if (data?.organizationId && data.stepId) {
    const dispatch: StepDispatch = { stepId: data.stepId, generation: dispatchGeneration(data) };
    withTenant(data.organizationId, (tx) =>
      updateStepIfCurrent(
        tx,
        dispatch,
        {
          status: 'failed',
          finishedAt: new Date(),
          heartbeatAt: null,
          failureReason: `runner_threw: ${String(err?.message ?? err).slice(0, 500)}`,
        },
        'running',
      ),
    ).catch((dbErr: any) =>
      logger.warn({ stepId: data.stepId, dbErr: dbErr?.message ?? dbErr }, 'failed to mark step as failed'),
    );
    // Tell the orchestrator too, or the run waits on this step forever:
    // a failed reply finishes the step and advances the workflow (and is
    // ignored there when the step was dispatched again meanwhile).
    replyQueue
      .add(
        'reply',
        {
          ...data,
          credentialGeneration: dispatch.generation,
          outcome: {
            kind: 'failed',
            reason: `runner_threw: ${String(err?.message ?? err).slice(0, 500)}`,
          },
        },
        { removeOnComplete: 1000, removeOnFail: 1000 },
      )
      .catch((qErr: any) =>
        logger.warn(
          { stepId: data.stepId, qErr: qErr?.message ?? qErr },
          'failed to send the failed reply',
        ),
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
    // mid-step, its sandbox containers may still be around. The sweep
    // goes through the sandbox names the driver recorded when it created
    // them (it never lists the host's containers) and removes the ones
    // that exited or never started more than 1h ago, plus any still
    // running past the sandbox lifetime bound + 15 minutes. It warn-logs
    // and carries on when the Docker CLI fails. No-op for non-docker
    // drivers.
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
    logger.info({ concurrency, slotLimits, sandboxDriver: d.name }, 'runner started');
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

/** A step outcome without its transcript (kept in the transcript store), for the reply queue. */
function withoutTranscript<T extends object>(outcome: T): Omit<T, 'transcript'> {
  const { transcript: _transcript, ...rest } = outcome as T & { transcript?: unknown };
  return rest;
}
