import path from 'node:path';
import { createDecipheriv } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { Logger } from 'pino';
import {
  ORG_SPEND_LIMIT_REACHED,
  effectiveBaseBranch,
  installationAuthorizerForOrg,
  isInstallationBoundToOrg,
  StepSupersededError,
  dispatchGeneration,
  spendLimitStopReason,
  withoutNul,
  withTenant,
} from '@mergecrew/db';
import { stepWriter, type StepUpdate } from './step-writer.js';
import {
  AutoPromoteRule,
  applyBudgetProfile,
  autoPromoteMatches,
  budgetTokens,
  checkBlastRadius,
  clampBudgetForRun,
  evaluateRunWhen,
  runBudgetReached,
  effectiveRunCap,
  runCapSource,
  computeRiskScore,
  isTrustedOrgId,
  issuesClosedByRun,
  backlogFileEdits,
  branchUpdateOf,
  branchUpdateResultOf,
  parsePackageJsonDiff,
  resolveAgentByRef,
  runDryRunOf,
  runSkipsPlanning,
  agentKindWritablePaths,
  lifecycleSkillWarnings,
  promptAsksForOutputFormat,
  DEFAULT_MAX_STEPS_PER_RUN,
  DEFAULT_MAX_TOOL_CALLS_PER_STEP,
  DEFAULT_DENIED_PATHS,
  DEFAULT_RISK_SENSITIVE_PATHS,
  NO_AUTO_PROMOTE_CATEGORIES,
  matchPathRule,
  ValidationError,
  agentWritesCode,
  finishedPrTitle,
  summarizeDiff,
  unfinishedCommitMessage,
  unfinishedPrTitle,
  unfinishedStopOf,
  type AgentDefinition,
  type AutoPromoteRule as AutoPromoteRuleType,
  type BlastRadiusLimits,
  type BranchUpdateCheck,
  type BranchUpdateRequest,
  type MergecrewConfig,
  type PackageJsonVersionChange,
  type StepOutcome,
  type TestSummary,
} from '@mergecrew/domain';

import { parseTestOutput, mergeIntoSummary } from './test-summary.js';
import { computeRiskChip, type RiskLevel } from './risk-chip.js';
import { Eventlog } from '@mergecrew/eventlog';
import { defaultConfig } from '@mergecrew/config-yaml';
import {
  CapabilityRouter,
  CircuitBreaker,
  ProviderRegistry,
  agentModelOverride,
  chat as chatLlm,
  estimateUsd,
  priceFor,
  promptTokens,
  llmProfileFromRow,
  providerConfigFromRow,
  selectDefaultProfile,
  type LlmProfile,
} from '@mergecrew/llm';
import {
  stockSkills,
  buildHttpSkill,
  SkillExecutor,
  buildPolicyEngineFromEnv,
  isHighImpactSkill,
  isProductionEnv,
  registerKnownSecret,
  assertNoSecrets,
  runBranchName,
  type SkillExecutionContext,
} from '@mergecrew/skills';
import {
  gitDiffPatch,
  gitStageAllAndList,
  gitStagedPathsDifferingFrom,
} from '@mergecrew/adapters-vcs';
import {
  branchHeadSha,
  checkDeployAllowed,
  getLocalBranchStats,
  scanChangesetBeforePush,
} from './git-gates.js';
import type { SandboxDriver, SandboxHandle } from '@mergecrew/sandbox-driver';
import { GitHubProvider, createBoundGitHubProvider, getGitHubAppCredentials, type VcsProvider } from '@mergecrew/adapters-vcs';
import type { DeployHandle, DeployProvider } from '@mergecrew/adapters-deploy';
import {
  deployRowUpdate,
  devDeployWaitMs,
  followDeploy,
  selectDevDeployProvider,
} from './dev-deploy.js';
import {
  GitHubIssuesProvider,
  type TrackerProvider,
} from '@mergecrew/adapters-tracker';

import { skillOutput } from './skill-output.js';
import { mintTrackerInstallationToken } from './tracker-token.js';
import { unsupportedTracker } from './unsupported-tracker.js';
import { intakePolicyForRun } from './intake.js';
import {
  allApplicableReviewersApproved,
  changedPathsForRun,
  closeRunChangesetsForBudget,
  loadRunSpend,
  loadOrgSpendLimit,
  isOrgSpendLimitStop,
  resolveRunBudgetProfile,
  runBudgetStopReason,
  loadRunOptions,
  skipStepForRunWhen,
  withRunInstruction,
} from './run-gates.js';
import { buildPrBody } from './pr-body.js';
import { issueFilingPolicyForRun } from './issue-filing.js';
import {
  finishBacklogModeStep,
  grantBacklogModeSkills,
  isBacklogModeInput,
  loadBacklogModeInput,
} from './backlog-mode.js';
import {
  announceIssueClaim,
  claimQueuedIntent,
  contextPathsInstruction,
  releaseUnclaimedRunTask,
  runPickedUpTask,
  takeRunTask,
  type ClaimedIntent,
} from './intent-claim.js';
import { NO_PLAN_MODE, noPlanCoderInput, withNoPlanNote } from './no-plan.js';
import {
  afterUnfinishedSave,
  commitUnfinishedWork,
  failOnUncommittedToolCallLimit,
  holdUnfinishedChangeset,
  lastAgentNotes,
  loadRunContinuation,
  resolveUnfinishedHold,
  resumeContinuation,
  withContinuation,
  type UnfinishedSave,
} from './unfinished-work.js';
import {
  branchUpdateCoderInput,
  branchUpdateDiffFor,
  branchUpdateReviewerInput,
  prepareBranchUpdateWorkspace,
  pushBranchUpdate,
  withBranchUpdateCoderNote,
  withBranchUpdateReviewerNote,
} from './branch-update.js';
const TRACKER_TOKEN_SECRET = 'TRACKER_TOKEN';
const ERROR_TRACKER_TOKEN_SECRET = 'ERROR_TRACKER_TOKEN';
/**
 * Status the orchestrator writes on a finished agent step. Prior-step
 * lookups filter on it (#882: they used `'completed'`, the loop outcome
 * kind, so the Coder never saw the plan and engineers never saw the spec).
 */
const STEP_DONE = 'done';
import { CompositeCommsProvider, emailConfigFromEnv } from '@mergecrew/adapters-comms';
import {
  runAgentStep,
  BudgetTracker,
  PolicyEngine,
  PLANNER_AGENT_KIND,
  CODER_AGENT_KIND,
  REVIEWER_AGENT_KIND,
  PM_AGENT_KIND,
  BACKEND_ENGINEER_AGENT_KIND,
  FRONTEND_ENGINEER_AGENT_KIND,
  QA_AGENT_KIND,
  SRE_AGENT_KIND,
  DESIGN_REVIEWER_AGENT_KIND,
  OBSERVATION_AGENT_KIND,
  BUG_TRIAGE_AGENT_KIND,
  DOC_WRITER_AGENT_KIND,
  PLANNER_DISCOVERY_SYSTEM_PROMPT,
  resolveSystemPrompt,
  PLANNER_BACKLOG_SYSTEM_PROMPT,
  parseBugTriageReport,
  parseDesignReviewVerdict,
  parseDocWriterReport,
  parseObservationReport,
  parsePlanPaths,
  parsePlannerDirections,
  parsePmSpec,
  parseQaVerdict,
  parseReviewerVerdict,
  type ParsedPmSpec,
  type PmSpecTarget,
} from '@mergecrew/agent-runtime';
import { transcriptStoreFromEnv } from '@mergecrew/transcript-store';
import type { CancellationCoordinator } from './cancellation.js';
import {
  workspaceRoot as resolveWorkspaceRoot,
  workspacePathForRun,
  bootstrapWorkspace,
  bootstrapWorkspaceViaDriver,
} from './workspace.js';
import { clampSandboxResources, resolveSandboxResources, sandboxLimitsFromEnv } from './runner-config.js';
import { maybeRunMiseInstall } from './mise-install.js';
import { maybeBuildDevcontainer } from './devcontainer-build.js';
import { maybeRunSetup } from './setup-script.js';
import { guardSandboxes } from './sandbox-guard.js';
import {
  stepCredentialClientFor,
  usesBrokeredSecrets,
  type StepCredentialClient,
  type StepSecrets,
} from './step-credentials.js';
import { resolveCacheMounts } from './cache-mounts.js';
import { sandboxEgressRequest } from './sandbox-egress.js';

interface StepArgs {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentRef: string;
  eventlog: Eventlog;
  logger: Logger;
  /**
   * Optional in V1.3: when present, the runner registers the step's
   * AbortController so an external `run-cancel` pubsub message can stop it
   * mid-flight. Tests that exercise runStep() in isolation can omit this.
   */
  cancellation?: CancellationCoordinator;
  /**
   * Sandbox driver selected by `RUNNER_SANDBOX`. The runner threads it
   * through the skill execution context so shell-bound skills will (per
   * #560) exec via the driver instead of calling `execa` on the host
   * directly. In #556 the field is plumbed but stock skills don't yet
   * use it.
   */
  driver: SandboxDriver;
  /**
   * V2.ag (ADR-0009). 'local' (default) → host-side bootstrap runs git
   * clone on the supervisor disk. 'agent' → driver-mediated bootstrap
   * runs `git clone` via `driver.exec` inside the BYO agent's sandbox
   * (the supervisor's host workspace is meaningless to the remote
   * agent).
   */
  executor?: 'local' | 'agent';
  /**
   * Step-scoped credential minted by the orchestrator. Traded with the
   * API for this step's decrypted secrets and GitHub installation tokens
   * when the runner holds no KMS master key / App private key.
   */
  stepCredential?: string;
  /**
   * The job's credential client, when the caller already built one (the
   * supervisor does, so a GitHub Actions launch and the step share one
   * fetch of the step's secrets). Built from `stepCredential` otherwise.
   */
  credentialClient?: StepCredentialClient;
  /**
   * The step's `credential_generation` for this dispatch (see
   * @mergecrew/db step-dispatch). Every write about the step is
   * conditional on it; once the step is dispatched again they change
   * nothing and the step stops. Read from `stepCredential` when unset.
   */
  credentialGeneration?: number;
}

/**
 * Run one agent step. Every sandbox the step starts is stopped when the
 * step ends, however it ends: the normal path stops its own sandbox, and
 * the guard stops anything still running after an early return or an
 * exception.
 */
export async function runStep(args: StepArgs): Promise<StepOutcome> {
  const guard = guardSandboxes(args.driver, (handle, err) =>
    args.logger.warn(
      {
        event: 'runner.sandbox_stop_failed',
        stepId: args.stepId,
        sandbox: handle.id,
        err: (err as Error)?.message ?? err,
      },
      'sandbox stop failed after the step ended',
    ),
  );
  try {
    return await runStepInner({ ...args, driver: guard.driver });
  } finally {
    const leftover = guard.live();
    if (leftover.length > 0) {
      args.logger.warn(
        {
          event: 'runner.sandbox_stopped_by_guard',
          stepId: args.stepId,
          sandboxes: leftover.map((h) => h.id),
        },
        'stopping sandboxes the step left running',
      );
      await guard.stopAll();
    }
  }
}

async function runStepInner(args: StepArgs): Promise<StepOutcome> {
  const { organizationId, projectId, runId, workflowRunId, stepId, agentRef, eventlog, logger, cancellation, driver } = args;
  const executor = args.executor ?? 'local';

  // This job's dispatch of the step. Every write about the step goes
  // through `step` (step-writer.ts), which only changes it while this
  // dispatch is the step's current one. Once the step has been
  // dispatched again (heartbeat re-dispatch, resume), the writes are
  // dropped, the agent loop is aborted, and the step ends with
  // StepSupersededError instead of a reply: the new dispatch owns the
  // step's status, output, totals and transcript.
  const step = stepWriter({
    organizationId,
    dispatch: { stepId, generation: args.credentialGeneration ?? dispatchGeneration(args) },
    logger,
  });
  // Step output can quote tool output; Postgres rejects NUL in json.
  const writeStep = (data: StepUpdate) =>
    step.write(data.output === undefined ? data : { ...data, output: withoutNul(data.output) });

  // Defense in depth: a step might have been queued before the user
  // cancelled the run. Don't waste an LLM call on it. The orchestrator
  // also checks at dispatch, but a queued job that was already in flight
  // when the user clicked cancel still arrives here.
  const runRow = await withTenant(organizationId, (tx) =>
    tx.dailyRun.findUnique({ where: { id: runId }, select: { status: true, metadata: true } }),
  );
  if (runRow?.status === 'cancelled') {
    await writeStep({ status: 'cancelled', finishedAt: new Date(), heartbeatAt: null });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'AGENT_STEP_FAILED',
      actor: { kind: 'system' },
      payload: { reason: 'run_cancelled', agentRef },
    });
    return { kind: 'cancelled' };
  }

  // A branch update run (branch-update.ts): it works on an open pull
  // request of an earlier run instead of a task.
  const branchUpdate = branchUpdateOf(runRow?.metadata);

  const started = await writeStep({
    status: 'running',
    startedAt: new Date(),
    heartbeatAt: new Date(),
    attempt: { increment: 1 },
  });
  if (!started) throw new StepSupersededError(stepId, step.dispatch.generation);

  // Liveness heartbeat (V1.4 dead-runner recovery, #10). The orchestrator's
  // sweeper re-dispatches steps whose heartbeat goes stale on the assumption
  // the runner died. We tick every 15s by default — well under the sweeper's
  // 90s staleness threshold so a brief DB hiccup doesn't trigger recovery.
  const heartbeatIntervalMs = Number(process.env.RUNNER_HEARTBEAT_INTERVAL_MS ?? 15_000);
  // A heartbeat that matches no row means the step was dispatched again:
  // `writeStep` aborts the agent loop and the timer stops.
  const heartbeatTimer = setInterval(() => {
    writeStep({ heartbeatAt: new Date() })
      .then((current) => {
        if (!current) clearInterval(heartbeatTimer);
      })
      .catch((err: any) =>
        logger.warn({ stepId, err: err?.message ?? err }, 'heartbeat write failed'),
      );
  }, heartbeatIntervalMs);
  // Don't keep the process alive just for the heartbeat.
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  const stopHeartbeat = () => clearInterval(heartbeatTimer);
  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: stepId,
    type: 'AGENT_STEP_STARTED',
    actor: { kind: 'system' },
    payload: { agentRef },
  });

  const lc = await withTenant(organizationId, (tx) =>
    tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
  );
  const cfg = (lc?.parsed ?? {}) as MergecrewConfig;
  // Resolution order: lifecycle agents → stock fallback (planner/coder/
  // reviewer for careful-profile projects whose lifecycle YAML doesn't
  // define them) → the default roster's definition for built-in refs
  // like 'discovery'/'pm' (saved lifecycles are stored as written, not
  // merged with the default) → empty stub. Keeping all of it in one
  // place so the runner never has to know about graphProfile directly.
  const agentDef = (resolveAgentByRef(cfg.agents, agentRef) ?? defaultConfig().agents[agentRef] ?? {
    kind: agentRef,
    skills: [],
    do_not_touch: [],
    fallback: [],
    maxStepsPerRun: DEFAULT_MAX_STEPS_PER_RUN,
    maxToolCallsPerStep: DEFAULT_MAX_TOOL_CALLS_PER_STEP,
  }) as AgentDefinition;
  // Bindings the runtime will drop (a write skill on a read-only kind,
  // an unknown skill name). The step still runs without them.
  for (const w of lifecycleSkillWarnings({ agents: { [agentRef]: agentDef }, skills: cfg.skills ?? {} })) {
    logger.warn({ event: 'runner.skill_binding_dropped', stepId, agentRef, path: w.path }, w.message);
  }
  // A custom systemPrompt on a kind whose final message is parsed gets its
  // output format appended by the runtime when the prompt doesn't ask for
  // it (resolveSystemPrompt), so the step's output still parses.
  if (
    agentDef.systemPrompt !== undefined &&
    !promptAsksForOutputFormat(agentDef.kind, agentDef.systemPrompt)
  ) {
    logger.info(
      { event: 'runner.output_format_appended', stepId, agentRef, kind: agentDef.kind },
      `agent "${agentRef}" (kind ${agentDef.kind}) has a custom systemPrompt without its output format; appending it`,
    );
  }

  // Tenant secrets. Without KMS_MASTER_KEY in this process (the
  // production split) they come decrypted from the API, for this step
  // only, against the step credential.
  const credentialClient =
    args.credentialClient ?? stepCredentialClientFor(stepId, args.stepCredential);
  let brokered: StepSecrets | undefined;
  if (usesBrokeredSecrets()) {
    if (!credentialClient) {
      throw new Error(
        'runner has no KMS_MASTER_KEY and this step has no step credential (or MERGECREW_INTERNAL_API_URL / API_BASE_URL is unset); set MERGECREW_STEP_CREDENTIAL_KEY on the API and orchestrator',
      );
    }
    brokered = await credentialClient.secrets();
  }

  const llmProviders = await withTenant(organizationId, (tx) =>
    tx.llmProvider.findMany({ where: { organizationId } }),
  );
  const profiles = await withTenant(organizationId, (tx) =>
    tx.llmProfile.findMany({ where: { organizationId }, orderBy: { createdAt: 'asc' } }),
  );
  const orgDefaults = await withTenant(organizationId, (tx) =>
    tx.organization.findUnique({
      where: { id: organizationId },
      select: { defaultLlmProfileId: true },
    }),
  );

  // Credentials — and for Bedrock the region — come from the tenant's
  // provider row only. A Bedrock provider without stored credentials fails
  // closed instead of using this host's ambient AWS credentials. The
  // provider's model list and per-model capability declarations come
  // from the row too.
  const registry = new ProviderRegistry(
    llmProviders.map((p) =>
      providerConfigFromRow(
        p,
        brokered ? () => brokered!.llmProviders[p.id] ?? '' : decryptDevOnly,
      ),
    ),
  );
  const router = new CapabilityRouter(registry, new CircuitBreaker());

  // The org's default profile (selectDefaultProfile): the same one
  // nightly evals use.
  const profileRow = selectDefaultProfile(profiles, orgDefaults?.defaultLlmProfileId);
  const profile: LlmProfile = profileRow
    ? llmProfileFromRow(profileRow)
    : { id: 'default', name: 'default', preferenceOrder: [], capabilityRouting: {} };

  // Per-run shared workspace. In dev defaults to a tmp dir; in prod set
  // RUNNER_WORKSPACE_ROOT to an ephemeral, writable location (e.g. the
  // container's /var/mergecrew/work mount).
  //
  // One workspace per dailyRun — the first step in a run clones the
  // connected repo into it; subsequent steps reuse the same working tree
  // (so the coder sees the planner's branch, the reviewer sees the
  // coder's diff, etc). Cleanup is run-terminal: orchestrator.completeRun
  // and api.cancel enqueue a `runner.workspace-cleanup` job that rms the
  // directory once the run reaches a terminal state.
  //
  // mode 0700: the workspace contains decrypted secrets, the repo
  // checkout, and tool outputs — none readable to other users on the
  // host. `recursive: true` only sets the mode on the leaf, so we mkdir
  // the root with the same mode first to lock the whole chain.
  await fs.mkdir(resolveWorkspaceRoot(), { recursive: true, mode: 0o700 });
  const workspacePath = workspacePathForRun(runId);
  await fs.mkdir(workspacePath, { recursive: true, mode: 0o700 });

  // Resolve per-project image + resources from the lifecycle yaml
  // (#559). When the project leaves the `runner` block empty the driver
  // falls back to its supervisor-level defaults. The lifecycle row is
  // re-read below for agent / gate resolution, but we need the runner
  // block before driver.start() so the docker driver gets the right
  // image on container create.
  const earlyLifecycle = await withTenant(organizationId, (tx) =>
    tx.lifecycle.findFirst({
      where: { projectId },
      orderBy: { version: 'desc' },
      select: { parsed: true },
    }),
  );
  const earlyCfg = (earlyLifecycle?.parsed ?? {}) as MergecrewConfig;
  // Operator ceilings (#899): a project can't ask for more CPU / memory
  // than RUNNER_SANDBOX_MAX_CPU / RUNNER_SANDBOX_MAX_MEMORY allow. The env
  // was validated at startup (main.ts).
  const { resources: sandboxResources, clamped: clampedResources } = clampSandboxResources(
    resolveSandboxResources(earlyCfg.runner),
    sandboxLimitsFromEnv(process.env),
  );
  if (clampedResources.length > 0) {
    logger.warn(
      { event: 'runner.sandbox_resources_clamped', stepId, projectId, clamped: clampedResources },
      `runner.resources in mergecrew.yaml exceeds the operator ceiling; clamped (${clampedResources.join(', ')})`,
    );
  }

  // Image resolution (#570 + #559): if the project ships
  // `.devcontainer/devcontainer.json` and the supervisor can build it,
  // that image wins over `runner.image` from mergecrew.yaml. Stock
  // catalog detection (#566) is downstream of both — handled by the
  // driver when neither is set. Build failures fall back transparently.
  //
  // We bootstrap the workspace (clone) BEFORE this hook so the
  // devcontainer file is present on disk.
  let sandboxImage: string | undefined = earlyCfg.runner?.image;

  // Per-project cache mounts (#572). Resolves runner.cache.paths to
  // host-side directories tagged by (org_id, project_id); the driver
  // mounts each into the container. ProcessDriver ignores them.
  const cacheMounts = await resolveCacheMounts({
    organizationId,
    projectId,
    cachePaths: earlyCfg.runner?.cache?.paths,
  }).catch((err: any) => {
    logger.warn({ err: err?.message ?? err }, 'cache mounts resolution failed; continuing without persistent caches');
    return [];
  });

  // Sandbox egress: `runner.egress.allow` from mergecrew.yaml plus the
  // package registries for the project's stack (unless
  // `runner.egress.registries: false`). The docker driver enforces them
  // through the egress proxy when the runner has one; otherwise the
  // sandbox stays on `--network none` (see sandbox-egress.ts). Resolved
  // when the sandbox starts, after the checkout exists.
  const sandboxEgressConfig = earlyCfg.runner?.egress;

  // Start the per-step sandbox (#556, #559, #572, #573). Provisions a
  // per-run container with image + resources + cache mounts + egress
  // posture resolved above. Skills exec shell via the handle on
  // SkillExecutionContext.
  //
  // Cold-start timer (#565 dogfood gate): we record duration around
  // driver.start() and emit a SANDBOX_STARTED timeline event so the
  // bake-report can compare process vs docker cold-start overhead
  // without depending on pino log shipping.
  //
  // Host-side bootstrap runs BEFORE the sandbox starts (see below) so
  // the docker driver can mount the cloned `.git` read-only into the
  // container from the very first step.
  const startSandbox = async (): Promise<SandboxHandle> => {
    const egress = await sandboxEgressRequest(sandboxEgressConfig, workspacePath);
    const sandboxStartedAt = Date.now();
    const handle: SandboxHandle = await driver.start({
      runId,
      stepId,
      projectId,
      organizationId,
      workspacePath,
      image: sandboxImage,
      resources: sandboxResources,
      cacheMounts,
      egressAllowlist: egress.allow,
      egressDefaultHosts: egress.defaultHosts,
    });
    const sandboxColdStartMs = Date.now() - sandboxStartedAt;
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'SANDBOX_STARTED',
      actor: { kind: 'system' },
      payload: {
        driver: driver.name,
        image: sandboxImage ?? null,
        coldStartMs: sandboxColdStartMs,
      },
    });
    return handle;
  };

  // VCS adapter from env (used by the workspace bootstrap below and by
  // skills that touch the repo).
  const ghCreds = getGitHubAppCredentials();
  let vcs: VcsProvider | undefined;
  // Every installation-token mint (clone, push, PR, tracker, deploy)
  // goes through this check: refuse installations not bound to the
  // run's org in org_github_installations.
  const authorizeInstallation = installationAuthorizerForOrg(organizationId, withTenant);
  // Trusted-only intake (issues + PRs): the project's approval label and
  // a per-run permission cache, shared by the VCS and tracker adapters.
  const intakeTarget = await withTenant(organizationId, (tx) =>
    tx.trackerTarget.findFirst({ where: { projectId, disabledAt: null }, select: { config: true } }),
  );
  const intake = intakePolicyForRun(runId, intakeTarget?.config);
  if (ghCreds) {
    vcs = createBoundGitHubProvider({ ...ghCreds, authorizeInstallation, trustPolicy: intake });
  } else if (credentialClient) {
    // No App private key here: installation tokens are minted by the API,
    // scoped to this project's connected repository.
    vcs = createBoundGitHubProvider({
      appId: process.env.GITHUB_APP_ID?.trim() || 'api-minted',
      privateKey: '',
      mintInstallationToken: (req) => credentialClient.mintInstallationToken(req),
      authorizeInstallation,
      trustPolicy: intake,
    });
  }

  // Workspace bootstrap (idempotent, runs once per dailyRun). The first
  // step to land for this run finds an empty workspace and clones the
  // connected repo; subsequent steps see `.git` and skip. Fail fast when
  // there is no ConnectedRepo (or no GitHub App creds) — an agent can't
  // plan or code against a phantom repo, and silently planning over an
  // empty workspace is what produced the original "0 paths" symptom.
  //
  // Stub / demo mode (#191, #374) short-circuits the LLM and returns
  // canned outcomes inside `runAgentStep`. Those paths don't read the
  // workspace at all, so the bootstrap (which requires a real
  // ConnectedRepo + GitHub App creds) is bypassed. This is what keeps
  // the e2e-loop smoke test and the demo-mode "Run now" button working
  // against the seeded demo project, which has no real repo connection.
  const stubMode =
    process.env.MERGECREW_AGENT_STUB === '1' ||
    process.env.MERGECREW_DEMO_MODE === '1';
  const fetchConnectedRepo = async () => {
    const row = await withTenant(organizationId, (tx) =>
      tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
    );
    if (!row) return null;
    return {
      installationId: row.installationId,
      repoId: row.repoId,
      repoFullName: row.repoFullName,
      defaultBranch: effectiveBaseBranch(row),
    };
  };
  // V2.ag (ADR-0009): for the BYO agent executor the host workspace
  // is meaningless to the remote agent — clone inside the agent's
  // sandbox via `driver.exec` instead. Stub/demo mode still
  // short-circuits both paths.
  //
  // The BYO path needs the sandbox first (it clones through it); the
  // host path clones first and starts the sandbox afterwards.
  const earlySandbox = executor === 'agent' ? await startSandbox() : undefined;
  const bootstrap = stubMode
    ? ({ kind: 'reused' } as const)
    : earlySandbox
      ? await bootstrapWorkspaceViaDriver({
          driver,
          handle: earlySandbox,
          vcs,
          fetchConnectedRepo,
          logger,
        })
      : await bootstrapWorkspace({
          workspacePath,
          vcs,
          fetchConnectedRepo,
          logger,
          // Agents never write on the default branch: the runner puts
          // HEAD on its own `mergecrew/<run-id>` branch right away. A
          // branch update works on the pull request's branch instead
          // (prepareBranchUpdateWorkspace below).
          runBranch: branchUpdate ? undefined : runBranchName(runId),
        });
  if (bootstrap.kind === 'failed') {
    if (earlySandbox) await driver.stop(earlySandbox).catch(() => {});
    const failureReason =
      bootstrap.reason === 'clone_failed'
        ? `clone_failed: ${bootstrap.message.slice(0, 500)}`
        : bootstrap.reason;
    await writeStep({
      status: 'failed',
      failureReason,
      finishedAt: new Date(),
      heartbeatAt: null,
    });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'AGENT_STEP_FAILED',
      actor: { kind: 'system' },
      payload: { reason: bootstrap.reason, agentRef, message: bootstrap.message },
    });
    stopHeartbeat();
    return { kind: 'failed', reason: bootstrap.reason };
  }

  // Branch update: put the workspace on the pull request's branch with
  // the base merged in (once per run; later steps find it there). The
  // merge runs on the supervisor's checkout, so a remote-agent runner
  // can't do it. A run that can't start the update ends its step with
  // the reason, and the orchestrator ends the run there.
  let branchUpdateConflicts: string[] = [];
  if (branchUpdate && !stubMode) {
    const repo = await fetchConnectedRepo();
    const prepared =
      executor === 'agent'
        ? ({
            kind: 'failed',
            reason: 'unsupported_runner',
            message: 'branch updates need the built-in runner',
          } as const)
        : !vcs || !repo
          ? ({
              kind: 'failed',
              reason: 'prepare_failed',
              message: 'no connected repository or GitHub App',
            } as const)
          : await prepareBranchUpdateWorkspace({
              workspacePath,
              vcs,
              repo: { ...repo, repoId: repo.repoId ?? undefined },
              request: branchUpdate,
              organizationId,
              logger,
            });
    if (prepared.kind === 'failed') {
      if (earlySandbox) await driver.stop(earlySandbox).catch(() => {});
      logger.info(
        { stepId, reason: prepared.reason, message: prepared.message },
        'branch update: not started',
      );
      const output = {
        branchUpdate: {
          pushed: false,
          reason: prepared.reason,
          previousHeadSha: branchUpdate.previousHeadSha,
          text: prepared.message.slice(0, 500),
        },
      };
      await writeStep({ output: output as any });
      stopHeartbeat();
      return { kind: 'completed', output };
    }
    branchUpdateConflicts = prepared.conflicted;
  }

  // Conditional agents (`runWhen`). Evaluated right before the agent
  // would start, against the run branch diffed with the base branch in
  // this run's workspace. No matching path: the step completes as
  // skipped (no sandbox, no model call); a skipped Reviewer approves.
  // When the diff can't be read (remote-agent executor, git error) the
  // agent runs.
  if (agentDef.runWhen) {
    const changed =
      executor === 'agent'
        ? null
        : await changedPathsForRun({
            organizationId,
            projectId,
            runId,
            workspacePath,
            branch: branchUpdate?.branch,
          });
    const decision = evaluateRunWhen(agentDef.runWhen, changed);
    logger.info({ stepId, agentRef, run: decision.run, reason: decision.reason }, 'runWhen evaluated');
    if (!decision.run) {
      if (earlySandbox) await driver.stop(earlySandbox).catch(() => {});
      stopHeartbeat();
      return skipStepForRunWhen({
        organizationId,
        projectId,
        runId,
        workflowRunId,
        stepId,
        agentRef,
        agentDef,
        decision,
        eventlog,
        credentialGeneration: step.dispatch.generation,
      });
    }
  }

  // Budget profile (per-task budgets) and the per-agent run clamp
  // (#351). The profile's agent overrides replace this agent's budgets
  // for this run only; its `run` cap bounds the whole run. A run that
  // already reached its cap stops here, before any model call: the
  // orchestrator fails it on the `run_budget_exhausted` reason.
  const runBudgetProfile = await resolveRunBudgetProfile({
    organizationId,
    projectId,
    runId,
    workflowRunId,
    stepId,
    cfg,
    eventlog,
  });
  const profiledBudget = applyBudgetProfile(agentDef, agentRef, runBudgetProfile?.profile);
  const agentBudgetSpec = await computeEffectiveBudget({
    organizationId,
    workflowRunId,
    agentKind: agentDef.kind,
    agentRef,
    perStep: profiledBudget.budget,
    runBudget: profiledBudget.runBudget,
  });
  // The org's monthly spend limit (#888, $100 by default). Reached:
  // stop the run here, before the sandbox and any model call, the same
  // way as the whole-run cap below. While the step runs, the agent loop
  // re-checks it before every model call (`beforeModelCall`).
  const orgLimit = await loadOrgSpendLimit(organizationId);
  if (orgLimit.reached) {
    // The orchestrator records AGENT_STEP_FAILED / RUN_FAILED with this reason.
    const reason = spendLimitStopReason(orgLimit);
    await closeRunChangesetsForBudget({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      vcs,
      reason,
      eventlog,
      logger,
      kind: ORG_SPEND_LIMIT_REACHED,
    });
    if (earlySandbox) await driver.stop(earlySandbox).catch(() => {});
    stopHeartbeat();
    return { kind: 'budget_exhausted', reason };
  }

  // The whole-run cap: the profile's `run` cap and the hard USD cap
  // picked when the run was started, the lower one winning.
  const runOpts = await loadRunOptions(organizationId, runId);
  const runCap = effectiveRunCap(runBudgetProfile?.profile.run, runOpts.usdCap);
  const runCapLabel = runCapSource({
    profileName: runBudgetProfile?.name,
    profileRun: runBudgetProfile?.profile.run,
    usdCap: runOpts.usdCap,
  });
  let effectiveBudgetSpec = agentBudgetSpec;
  // Which dimensions the run cap (not the agent's own budget) bounds.
  const runCapBinding = { tokens: false, usd: false };
  if (runCap) {
    const runSpent = await loadRunSpend(organizationId, runId);
    if (runBudgetReached(runCap, runSpent)) {
      const reason = runBudgetStopReason(runCapLabel, runCap, runSpent);
      await closeRunChangesetsForBudget({
        organizationId,
        projectId,
        runId,
        workflowRunId,
        vcs,
        reason,
        eventlog,
        logger,
      });
      if (earlySandbox) await driver.stop(earlySandbox).catch(() => {});
      stopHeartbeat();
      return { kind: 'budget_exhausted', reason };
    }
    effectiveBudgetSpec = clampBudgetForRun({ perStep: agentBudgetSpec, runBudget: runCap, prior: runSpent });
    runCapBinding.usd =
      effectiveBudgetSpec?.usd !== undefined &&
      (agentBudgetSpec?.usd === undefined || effectiveBudgetSpec.usd < agentBudgetSpec.usd);
    runCapBinding.tokens =
      effectiveBudgetSpec?.tokens !== undefined &&
      (agentBudgetSpec?.tokens === undefined || effectiveBudgetSpec.tokens < agentBudgetSpec.tokens);
  }

  // Devcontainer build (#570). Disabled unless the operator sets
  // MERGECREW_ENABLE_DEVCONTAINER_BUILD=1 (it builds tenant Dockerfiles
  // on the host daemon — unsafe on shared hosts). When enabled, the
  // image is keyed by org + full build context and, on the host path,
  // used for this step's sandbox (which starts right below).
  const devcontainer = await maybeBuildDevcontainer({ workspacePath, organizationId, logger }).catch(
    (err: any) => ({ kind: 'failed' as const, reason: String(err?.message ?? err) }),
  );
  if (devcontainer.kind === 'built' || devcontainer.kind === 'cached') {
    sandboxImage = devcontainer.image;
  }

  const sandbox: SandboxHandle = earlySandbox ?? (await startSandbox());

  // Bootstrap project toolchain via mise (#568), in every step: each
  // step's sandbox starts with an empty home, where mise keeps its
  // installs. No-op when there's no .tool-versions / .mise.toml.
  // Failure is non-fatal: we log + continue so an
  // operator without mise in their image still gets a chance to run
  // the agent loop (build skills will fall back to whatever's on PATH).
  await maybeRunMiseInstall({
    workspacePath,
    driver,
    sandbox,
    logger,
    abortSignal: undefined,
  }).catch((err: any) =>
    logger.warn({ workspacePath, err: err?.message ?? err }, 'mise install hook threw'),
  );

  // Run the project's `runner.setup` commands (#572). Sentinel-deduped
  // so the same setup doesn't re-run across steps in the same workspace.
  await maybeRunSetup({
    workspacePath,
    driver,
    sandbox,
    setup: earlyCfg.runner?.setup,
    logger,
    abortSignal: undefined,
  }).catch((err: any) =>
    logger.warn({ workspacePath, err: err?.message ?? err }, 'runner.setup hook threw'),
  );

  // Deploy adapter selection: pick the dev target, decide adapter from its config.
  const dtRow = await withTenant(organizationId, (tx) =>
    tx.deployTarget.findFirst({ where: { projectId, kind: 'dev' } }),
  );
  // Rows flagged by the installation-ownership migration / webhooks stay
  // off until the owner reconfigures them.
  const dt = dtRow && !dtRow.disabledAt ? dtRow : null;
  // Logs why when the target gets no adapter (untrusted org, missing
  // provider token, unbound installation, unsupported adapter, ...).
  const deploy: DeployProvider | undefined = await selectDevDeployProvider({
    target: dt,
    trusted: isTrustedOrgId(organizationId),
    ghCreds,
    credentialClient,
    connectedRepo: dt ? await fetchConnectedRepo() : null,
    isInstallationBound: (installationId) =>
      withTenant(organizationId, (tx) =>
        isInstallationBoundToOrg(tx, organizationId, installationId),
      ),
    authorizeInstallation,
    logger,
  });

  // Tracker adapter — per-project. Reads tracker_targets + the encrypted
  // TRACKER_TOKEN secret. If either is missing we leave it undefined so skills
  // that need a tracker can fail with a clear message.
  //
  // GitHub Issues fast-path (#550): when the tracker is github-issues
  // and no TRACKER_TOKEN secret is stored, mint a fresh installation
  // token via the same GH App credentials the VCS provider uses.
  // Onboarding auto-creates this TrackerTarget on repo connect so the
  // operator doesn't have to wire up a PAT — Discovery and BugTriage
  // call `tracker.list_issues` on every run, and unconfigured trackers
  // surface as red dots in the timeline.
  let tracker: TrackerProvider | undefined;
  const trackerTarget = await withTenant(organizationId, (tx) =>
    tx.trackerTarget.findFirst({ where: { projectId, disabledAt: null } }),
  );
  if (trackerTarget) {
    const tokenRow = await withTenant(organizationId, (tx) =>
      tx.projectSecret.findFirst({
        where: { projectId, name: TRACKER_TOKEN_SECRET },
      }),
    );
    const storedToken = brokered
      ? (brokered.projectSecrets[TRACKER_TOKEN_SECRET] ?? null)
      : tokenRow
        ? decryptDevOnly(tokenRow.ciphertext)
        : null;
    // Decrypted tenant secret: outbound text containing it is refused.
    registerKnownSecret(storedToken);
    if (trackerTarget.adapterId === 'github-issues') {
      const repoFullName = (trackerTarget.config as any)?.repoFullName ?? '';
      if (repoFullName) {
        let issuesToken = storedToken;
        if (!issuesToken && vcs instanceof GitHubProvider) {
          // Fall back to the GH App installation token. Same credential
          // the VCS provider mints for clone/PR; same scopes cover the
          // Issues API.
          const repo = await withTenant(organizationId, (tx) =>
            tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
          );
          // Refuses any repo but the connected one; token is scoped to
          // that repo + issues and passes the org-binding check.
          const minted = await mintTrackerInstallationToken({
            vcs,
            trackerRepoFullName: repoFullName,
            connectedRepo: repo,
          });
          if (minted.ok) {
            issuesToken = minted.token;
            registerKnownSecret(issuesToken);
          } else {
            logger.warn(
              { projectId, reason: minted.reason, err: minted.message },
              'github-issues tracker: no installation token; tracker disabled for this step',
            );
          }
        }
        if (issuesToken) {
          // Trusted-only intake is enforced inside the adapter for both
          // the App token and a user-supplied TRACKER_TOKEN.
          tracker = new GitHubIssuesProvider({
            installationToken: issuesToken,
            repoFullName,
            approvalLabel: intake.approvalLabel,
            appBotLogin: intake.appBotLogin,
            trustCache: intake.cache,
          });
        }
      }
    } else if (trackerTarget.adapterId === 'linear') {
      // Saved before Linear was withdrawn: tracker skills say it isn't
      // supported rather than half working (see unsupported-tracker.ts).
      tracker = unsupportedTracker('linear');
      logger.warn(
        { projectId, adapterId: trackerTarget.adapterId },
        "linear tracker isn't supported by runs; tracker skills refuse for this step",
      );
    }
  }

  const comms = new CompositeCommsProvider({
    email: emailConfigFromEnv(),
  });

  // Error-tracker config — per-project. Reads error_targets + the encrypted
  // ERROR_TRACKER_TOKEN secret. Plumbed into ctx.config.sentry so the
  // `errors.list_recent` skill can call the upstream API. Missing rows are
  // soft-failed: the skill returns `{issues: []}` when not configured.
  let sentryConfig: { token: string; org: string; project: string } | undefined;
  const errorTarget = await withTenant(organizationId, (tx) =>
    tx.errorTarget.findUnique({ where: { projectId } }),
  );
  if (errorTarget) {
    const tokenRow = await withTenant(organizationId, (tx) =>
      tx.projectSecret.findFirst({
        where: { projectId, name: ERROR_TRACKER_TOKEN_SECRET },
      }),
    );
    const errorToken = brokered
      ? brokered.projectSecrets[ERROR_TRACKER_TOKEN_SECRET]
      : tokenRow
        ? decryptDevOnly(tokenRow.ciphertext)
        : undefined;
    if (errorToken && errorTarget.adapterId === 'sentry') {
      const token = errorToken;
      registerKnownSecret(token);
      const cfg = errorTarget.config as { org?: string; project?: string };
      if (cfg.org && cfg.project) {
        sentryConfig = { token, org: cfg.org, project: cfg.project };
      }
    }
  }

  // Policy engine (#581 / #554 T-5). Built once per supervisor lifetime
  // from `SKILL_SIGNING_KEY`. When the key is absent we skip the per-
  // agent + high-impact gates — same back-compat path the test suite
  // uses, and acceptable for V0 process-driver deployments where the
  // LLM has no path to the executor anyway.
  const skillPolicy = buildPolicyEngineFromEnv();
  if (!skillPolicy) {
    logger.warn(
      { event: 'runner.skill_policy_disabled', failClosed: isProductionEnv() },
      isProductionEnv()
        ? 'SKILL_SIGNING_KEY not set in production — high-impact skills (commit, PR, revert, deploy) will be REFUSED until the key is configured.'
        : 'SKILL_SIGNING_KEY not set — per-agent allowlist + high-impact call-token gates are disabled (non-production only).',
    );
  }
  // Normalize agent skill list to bare names — the AgentDefinition
  // surface allows `{ name, config }` objects for per-skill config, but
  // the policy engine only needs the names.
  const allowedSkillNames = agentDef.skills.map((s) =>
    typeof s === 'string' ? s : s.name,
  );
  // Set once the step input is known: a backlog-mode step files issues
  // (granted skills, and the approval label when the project opted in).
  let backlogMode = false;

  const skills = new SkillExecutor({ policy: skillPolicy ?? undefined });
  skills.registerAll(stockSkills);
  // Custom skills never replace a built-in skill or take a reserved name;
  // the lifecycle validation refuses those, and this covers lifecycles
  // stored before it did.
  for (const [name, def] of Object.entries(cfg.skills ?? {})) {
    const refused = skills.registerCustom(buildHttpSkill(name, def));
    if (refused) logger.warn({ event: 'runner.custom_skill_refused', skill: name }, refused);
  }

  // Read the project's egress allowlist (#10) and dry-run flag (#284).
  // egressAllowlist NULL = no restriction (back-compat); the skill
  // execution layer honors the value as-is.
  // dryRun TRUE = produce a changeset but skip the VCS push, PR-open
  // and deploy stages, and skip agent tools whose effect would leave the
  // run (SkillExecutor, `skippedInDryRun`), so the operator can review
  // without remote side-effects. The value is the one recorded on the
  // run when it started; the project's current setting only applies to
  // runs started before it was recorded.
  const projectRow = await withTenant(organizationId, (tx) =>
    tx.project.findUnique({
      where: { id: projectId },
      select: { egressAllowlist: true, dryRun: true },
    }),
  );
  const egressAllowlist = (projectRow?.egressAllowlist as string[] | null | undefined) ?? null;
  const dryRun = runDryRunOf(runRow?.metadata) ?? projectRow?.dryRun ?? false;

  // The staged paths a branch update's commit is answerable for: those
  // that differ from the base (the PR's own changes and resolutions).
  const branchUpdateOwnPaths = async (paths: string[]): Promise<string[]> => {
    if (!branchUpdate) return paths;
    const own = await gitStagedPathsDifferingFrom(workspacePath, branchUpdate.baseBranch).catch(
      () => null,
    );
    if (!own) return paths;
    const ownSet = new Set(own);
    return paths.filter((p) => ownSet.has(p));
  };
  const policy = new PolicyEngine({
    agentDoNotTouch: agentDef.do_not_touch,
    // Kinds limited to part of the repo (DocWriter: docs only).
    agentWritablePaths: agentKindWritablePaths(agentDef.kind),
    projectSensitivePatterns: cfg.lifecycle?.human_gates?.sensitive_path_patterns ?? [],
    // Git metadata and the secret-level path rules (env files, keys,
    // credentials, Terraform state) are built-in hard blocks in the
    // PolicyEngine; CI / containers / IaC / migrations / auth / billing are
    // built-in approval paths. See PATH_RULES in @mergecrew/domain.
    projectHardBlocked: [],
    // Commit gate on the real staged diff (safe-git), not on the paths
    // the agent claims to be committing. A branch update's merge commit
    // also stages everything the base changed; only paths that differ
    // from the base are the update's own.
    stagedPathsProvider: async () => branchUpdateOwnPaths(await gitStageAllAndList(workspacePath)),
  });

  // Per-agent run budget enforcement (#351) and the budget profile's
  // whole-run cap: `effectiveBudgetSpec` is computed above, before the
  // sandbox starts.
  const budget = new BudgetTracker(effectiveBudgetSpec);
  const abortController = new AbortController();
  // Hook into the runner-wide cancellation coordinator so a `run-cancel`
  // pubsub message aborts this step mid-flight. The agent runtime already
  // returns `{ kind: 'cancelled' }` when the signal fires.
  const unregisterCancellation = cancellation?.register(runId, abortController);
  step.onSuperseded(() =>
    abortController.abort(new Error('step dispatched again; this dispatch was stopped')),
  );

  const buildSkillContext: (extra: { skillName: string; toolUseId: string }) => SkillExecutionContext = (extra) => ({
    organizationId,
    projectId,
    runId,
    agentStepId: stepId,
    workspacePath,
    abortSignal: abortController.signal,
    // #581 / #554 T-5: per-agent-kind allowlist + signed call-token for
    // high-impact skills. The skill executor honors these when a
    // PolicyEngine is configured (SKILL_SIGNING_KEY); otherwise both
    // gates are bypassed (back-compat).
    agentKind: agentDef.kind,
    allowedSkills: allowedSkillNames,
    callToken: (() => {
      const def = skills.get(extra.skillName);
      return skillPolicy && def && isHighImpactSkill(def)
        ? skillPolicy.mintCallToken({ stepId, skill: extra.skillName })
        : undefined;
    })(),
    logger: {
      info: (m, meta) => logger.info({ ...meta, skillName: extra.skillName }, m),
      warn: (m, meta) => logger.warn({ ...meta, skillName: extra.skillName }, m),
      error: (m, meta) => logger.error({ ...meta, skillName: extra.skillName }, m),
    },
    emit: async (kind, payload) => {
      // #576 — persist `egress.checked` audit events so the run-detail
      // "Network" section can surface every host the run tried to reach
      // (allowed and blocked). Other event kinds are unused for now.
      if (kind !== 'egress.checked') return;
      try {
        await withTenant(organizationId, (tx) =>
          tx.egressEvent.create({
            data: {
              organizationId,
              dailyRunId: runId,
              agentStepId: stepId,
              source: String(payload.source ?? 'skill'),
              origin: typeof payload.origin === 'string' ? payload.origin : null,
              host: String(payload.host ?? ''),
              port: typeof payload.port === 'number' ? payload.port : null,
              method: typeof payload.method === 'string' ? payload.method : null,
              decision: String(payload.decision ?? 'blocked'),
              reason: String(payload.reason ?? 'other'),
              mode: typeof payload.mode === 'string' ? payload.mode : 'enforced',
            },
          }),
        );
      } catch (err) {
        logger.warn(
          { err: (err as Error)?.message, kind, payload },
          'failed to persist egress event; continuing',
        );
      }
    },
    adapters: { vcs, deploy, tracker, comms },
    egressAllowlist,
    dryRun,
    driver,
    sandbox,
    config: {
      // Per-skill / per-step config bag the runner injects.
      adapterConfig: dt?.config ?? {},
      // The lifecycle's `build.commands` overrides, read by the build.*
      // skills in place of the detected stack commands.
      build: cfg.build,
      // Applied inside `repo.git.commit` after staging, right before the
      // commit object is written: hard-blocked paths can never be
      // committed even if something raced the loop-level gate.
      commitGuard: async (paths: string[]) => {
        const blocked = policy.hardBlockedPaths(await branchUpdateOwnPaths(paths));
        if (blocked.length > 0) {
          throw new ValidationError(`commit refused: hard-blocked paths staged: ${blocked.slice(0, 5).join(', ')}`);
        }
      },
      // `deploy.dev`: same sensitive-path gate as the runner's own
      // auto-deploy (workflows / CI / Dockerfiles / IaC need a human).
      deployGuard: async (branch: string) => {
        const repo = await fetchConnectedRepo();
        if (!repo) throw new ValidationError('deploy refused: no connected repository');
        const gate = await checkDeployAllowed({ workspacePath, branch, baseBranch: repo.defaultBranch });
        if (!gate.ok) throw new ValidationError(`deploy refused: ${gate.message}`);
      },
      // `tracker.create_issue`: per-run cap, proposed label, no approval label
      // (except backlog mode with `queueBacklogIssues` on).
      ...(trackerTarget
        ? {
            issueFiling: issueFilingPolicyForRun(organizationId, runId, trackerTarget.config, {
              backlogMode,
            }),
          }
        : {}),
      // `repo.git.open_pr`: issues (same repo) this run's tasks came
      // from, so the PR body says `Closes #<n>`.
      closesIssues: async (): Promise<number[]> => {
        const repo = await fetchConnectedRepo();
        if (!repo) return [];
        const rows = await withTenant(organizationId, (tx) =>
          tx.intentInboxItem.findMany({
            where: { pickedUpRunId: runId, sourceKey: { startsWith: 'github:issue:' } },
            select: { sourceKey: true },
          }),
        );
        return issuesClosedByRun(
          rows.map((r) => r.sourceKey),
          repo.repoFullName,
        );
      },
      ...(sentryConfig ? { sentry: sentryConfig } : {}),
      // Provider-routed LLM closure for skills that need to think (summarize,
      // draft spec, design review, …). The closure resolves a model that
      // satisfies the optional `requireVision` capability via the existing
      // CapabilityRouter and forwards messages through `chat()` so the
      // vision preflight (#112) and BudgetTracker boundaries still apply.
      llm: {
        chat: async (req: {
          messages: any[];
          maxTokens?: number;
          temperature?: number;
          requireVision?: boolean;
        }) => {
          const need = req.requireVision ? { vision: true as const } : {};
          const resolved = router.resolve({
            capability: need,
            profile,
            agentKind: agentDef.kind,
            override: agentModelOverride(agentDef.model),
          });
          const r = await chatLlm({
            registry,
            providerId: resolved.providerId,
            modelId: resolved.modelId,
            messages: req.messages as any,
            maxTokens: req.maxTokens,
            temperature: req.temperature,
            signal: abortController.signal,
          });
          return {
            text: r.content,
            usage: { totalTokens: r.usage.totalTokens ?? 0 },
            providerId: r.providerId,
            modelId: r.modelId,
          };
        },
      },
    },
  });

  // Daily budget, checked once at step entry. The monthly spend limit
  // (#282, #888) is checked before the sandbox starts and again before
  // every model call (`beforeModelCall` below).
  const budgetGate = await checkDailyBudget(organizationId);
  if (budgetGate.exceeded) {
    stopHeartbeat();
    unregisterCancellation?.();
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'AGENT_STEP_FAILED',
      actor: { kind: 'system' },
      payload: {
        reason: 'org_daily_budget_exhausted',
        spentUsd: budgetGate.spent,
        budgetUsd: budgetGate.budget,
      },
    });
    return {
      kind: 'budget_exhausted',
      reason: `org daily budget exhausted: spent $${budgetGate.spent.toFixed(2)} of $${budgetGate.budget?.toFixed(2)}`,
    };
  }

  // A step that can carry on unfinished work from an earlier run: the
  // planning kinds that claim tasks, and code-writing kinds.
  const takesContinuation =
    !stubMode &&
    !branchUpdate &&
    executor !== 'agent' &&
    (agentDef.kind === PLANNER_AGENT_KIND ||
      agentDef.kind === PM_AGENT_KIND ||
      agentWritesCode(agentDef.kind, agentDef.skills));
  const initialInput = branchUpdate
    ? await synthesizeBranchUpdateInput({
        organizationId,
        projectId,
        runId,
        agentRef,
        agentKind: agentDef.kind,
        request: branchUpdate,
        conflicted: branchUpdateConflicts,
        workspacePath,
      })
    : withRunInstruction(
        await synthesizeAgentInput(
          organizationId,
          projectId,
          runId,
          agentRef,
          agentDef,
          cfg,
          async (intent) => {
            // Issue-backed task: the orchestrator comments on the issue once.
            await announceIssueClaim({
              intent,
              organizationId,
              projectId,
              runId,
              workflowRunId,
              stepId,
              eventlog,
              logger,
            });
            // An earlier run saved unfinished work for this task: continue on
            // its branch and changeset instead of starting over.
            if (takesContinuation && !dryRun && vcs) {
              await resumeContinuation({
                organizationId,
                projectId,
                runId,
                workflowRunId,
                stepId,
                intentId: intent.id,
                workspacePath,
                fetchBranch: async (branch) => {
                  const repo = await fetchConnectedRepo();
                  if (!repo) throw new Error('no connected repository');
                  await vcs!.fetchUpdate(workspacePath, branch, {
                    installationId: repo.installationId,
                    repoId: repo.repoId ?? undefined,
                    repoFullName: repo.repoFullName,
                    defaultBranch: repo.defaultBranch,
                  });
                },
                eventlog,
                logger,
              }).catch((err: unknown) => {
                logger.warn(
                  { runId, intentId: intent.id, err: (err as Error)?.message ?? err },
                  'continuation: lookup failed; starting from scratch',
                );
              });
            }
          },
          { hasRunInstruction: !!runOpts.instruction },
        ),
        runOpts.instruction,
      );
  if (branchUpdate && agentDef.kind === CODER_AGENT_KIND) {
    agentDef.systemPrompt = withBranchUpdateCoderNote(resolveSystemPrompt(agentDef));
  } else if (branchUpdate && agentDef.kind === REVIEWER_AGENT_KIND) {
    agentDef.systemPrompt = withBranchUpdateReviewerNote(resolveSystemPrompt(agentDef));
  }
  // The run continues unfinished work: tell the agent how far it got.
  const continuedInput = takesContinuation
    ? withContinuation(initialInput, await loadRunContinuation(organizationId, runId))
    : initialInput;
  // Discovery-mode planner (#492): swap the system prompt so the
  // planner explores instead of asking "what task?". Detected from the
  // input shape rather than re-querying the DB. The mutation is
  // step-scoped — agentDef is rebuilt by the caller on each step.
  const isPlannerDiscovery =
    agentDef.kind === PLANNER_AGENT_KIND &&
    typeof initialInput === 'object' &&
    initialInput !== null &&
    (initialInput as { mode?: string }).mode === 'discovery';
  if (isPlannerDiscovery) {
    agentDef.systemPrompt = PLANNER_DISCOVERY_SYSTEM_PROMPT;
  }
  // No-plan Coder (a budget profile's workflow without a Planner): it
  // plans and codes in one step, so its prompt drops the plan rules.
  if (
    agentDef.kind === CODER_AGENT_KIND &&
    typeof initialInput === 'object' &&
    initialInput !== null &&
    (initialInput as { mode?: string }).mode === NO_PLAN_MODE
  ) {
    agentDef.systemPrompt = withNoPlanNote(resolveSystemPrompt(agentDef));
  }
  // Backlog mode: the queue is empty, so this Planner / PM step files
  // tickets instead of planning code. Same prompt swap as discovery, plus
  // the tracker skills for this step only (see backlog-mode.ts).
  backlogMode =
    (agentDef.kind === PLANNER_AGENT_KIND || agentDef.kind === PM_AGENT_KIND) &&
    isBacklogModeInput(initialInput);
  const grantedSkills = backlogMode ? grantBacklogModeSkills(allowedSkillNames) : undefined;
  if (backlogMode) {
    agentDef.systemPrompt = PLANNER_BACKLOG_SYSTEM_PROMPT;
  }

  // Offset for this dispatch's tool-call sequence numbers (see recordToolCall).
  let toolSeqBase: number | null = null;
  // Build / test calls of a branch update's Coder, in order.
  const branchUpdateChecks: BranchUpdateCheck[] = [];
  const outcome = await runAgentStep({
    organizationId,
    projectId,
    runId,
    workflowRunId,
    agentStepId: stepId,
    agent: agentDef,
    skills,
    router,
    llmProfile: profile,
    policy,
    eventlog,
    budget,
    buildSkillContext,
    abortSignal: abortController.signal,
    capabilityFromAgent: () => ({
      tools: agentDef.skills.length > 0 || (grantedSkills?.length ?? 0) > 0,
      longContext: 200_000,
    }),
    initialInput: continuedInput,
    ...(grantedSkills ? { grantedSkills } : {}),
    // The org's monthly spend limit (#888), re-read before every model
    // call: other runs in the org spend against it too. Reached: the
    // step stops before the call, and the run stops below.
    beforeModelCall: async () => {
      const limit = await loadOrgSpendLimit(organizationId);
      return limit.reached ? spendLimitStopReason(limit) : null;
    },
    onGateRequired: async (decision, args2) => {
      // Only the step's current dispatch may pause the run on a gate.
      const ar = await step.whileCurrent(async (tx) => {
        const created = await tx.approvalRequest.create({
          data: {
            organizationId,
            projectId,
            workflowRunId,
            reason: decision.reason ?? 'sensitive_path',
            details: { skill: args2.skillName, input: args2.input, detail: decision.detail } as any,
            requiredRole: 'operator',
          },
        });
        await tx.runPause.create({
          data: {
            organizationId,
            dailyRunId: runId,
            stepId,
            kind: 'gate',
            approvalRequestId: created.id,
          },
        });
        return created;
      });
      if (!ar) throw new StepSupersededError(stepId, step.dispatch.generation);
      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        type: 'GATE_REACHED',
        actor: { kind: 'system' },
        payload: { reason: decision.reason, approvalRequestId: ar.id },
      });
      // Synchronous wait would tie up a runner slot indefinitely. Instead
      // hand control back to the orchestrator with the approval id; it
      // pauses the run and re-dispatches this same step once a human
      // resolves the approval.
      return { pending: true, approvalId: ar.id };
    },
    recordModelTurn: async (turn) => {
      const usd = turn.usdEstimate;
      const seq = await nextSequence('model', stepId);
      // The org's spend ledger records every model call, whichever
      // dispatch made it (spend limits and budgets count real spend).
      await withTenant(organizationId, (tx) =>
        tx.llmInvocation.create({
          data: {
            organizationId,
            projectId,
            runId,
            agentStepId: stepId,
            providerId: turn.providerId,
            modelId: turn.modelId,
            inputTokens: turn.usage.inputTokens,
            outputTokens: turn.usage.outputTokens,
            cacheReadTokens: turn.usage.cacheReadTokens ?? 0,
            cacheWriteTokens: turn.usage.cacheWriteTokens ?? 0,
            thinkingTokens: turn.usage.thinkingTokens ?? null,
            latencyMs: turn.latencyMs,
            usdEstimate: usd,
          },
        }),
      );
      // The step's own turns and totals: current dispatch only.
      await step.whileCurrent(async (tx) => {
        await tx.agentStep.update({
          where: { id: stepId },
          data: {
            // The whole prompt (uncached + cache read + cache write), so
            // a step's "in" count doesn't shrink when caching kicks in.
            // model_turns keeps the three buckets apart.
            totalInputTokens: { increment: promptTokens(turn.usage) },
            totalOutputTokens: { increment: turn.usage.outputTokens },
            totalUsdEstimate: { increment: usd },
          },
        });
        await tx.modelTurn.create({
          data: {
            organizationId,
            agentStepId: stepId,
            sequence: seq,
            providerId: turn.providerId,
            modelId: turn.modelId,
            inputTokens: turn.usage.inputTokens,
            outputTokens: turn.usage.outputTokens,
            cacheReadTokens: turn.usage.cacheReadTokens ?? 0,
            cacheWriteTokens: turn.usage.cacheWriteTokens ?? 0,
            thinkingTokens: turn.usage.thinkingTokens ?? null,
            latencyMs: turn.latencyMs,
            usdEstimate: usd,
          },
        });
      });
    },
    recordToolCall: async (call) => {
      // A re-dispatched step (stale-step sweeper) keeps its earlier tool
      // calls, and the agent loop numbers this dispatch's calls from 1:
      // continue after the ones already recorded.
      toolSeqBase ??= (await nextSequence('tool', stepId)) - 1;
      // The step's tool-call log, and what follows from it: current
      // dispatch only.
      const logged = await step.whileCurrent(async (tx) => {
        await tx.toolCall.create({
          data: {
            organizationId,
            agentStepId: stepId,
            sequence: toolSeqBase! + call.sequence,
            skillName: call.skillName,
            // Tool output can contain NUL, which Postgres rejects in json.
            input: withoutNul(call.input) as any,
            output: withoutNul(call.output ?? null) as any,
            isError: call.isError,
            startedAt: call.startedAt,
            finishedAt: call.finishedAt,
            sideEffectClass: call.sideEffectClass,
          },
        });
        return true;
      });
      if (!logged) return;
      // A branch update's checks decide whether the update is pushed.
      if (branchUpdate && BUILD_TEST_SKILLS.has(call.skillName)) {
        branchUpdateChecks.push({
          skill: call.skillName,
          failed: buildCallFailed(
            call.skillName,
            skillOutput<{ stdout?: string; stderr?: string; exitCode?: number }>(call.output),
            call.isError,
          ),
        });
      }
      // Materialize a Changeset row when an agent successfully commits.
      // Subsequent commits on the same branch update the existing row. A
      // branch update's commits belong to the pull request's changeset,
      // which already exists.
      if (call.skillName === 'repo.git.commit' && !call.isError && !branchUpdate) {
        await ensureChangesetForCommit({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          input: call.input as { message?: string; type?: string; scope?: string } | null,
          output: skillOutput<{ sha?: string; branch?: string; message?: string }>(call.output),
          eventlog,
          isDryRun: dryRun,
        });
      }
      // Capture build/test output into the active Changeset's testSummary.
      if (BUILD_TEST_SKILLS.has(call.skillName)) {
        await recordBuildResult({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          skillName: call.skillName,
          output: skillOutput<{ stdout?: string; stderr?: string; exitCode?: number }>(call.output),
          isError: call.isError,
          eventlog,
        });
      }
    },
  });

  // The step was dispatched again while the agent ran: stop before
  // anything acts on this dispatch's result (outputs, PRs, deploys).
  await step.assertCurrent().catch((err) => {
    stopHeartbeat();
    unregisterCancellation?.();
    throw err;
  });

  // A code-writing step ran out of turns (or budget) before it finished.
  // Nothing it did is lost: uncommitted work becomes a WIP commit, and the
  // run's changeset goes out below as a draft "Unfinished" PR held by an
  // `unfinished` approval (never auto-merged); the task is queued again
  // so the next run continues on the same branch (unfinished-work.ts).
  // A step that ran out of tool calls but answered in its grace turn
  // counts as stopped at the limit when it left work uncommitted.
  if (!branchUpdate && executor !== 'agent' && !stubMode) {
    await failOnUncommittedToolCallLimit(
      outcome,
      agentWritesCode(agentDef.kind, agentDef.skills),
      workspacePath,
    ).catch((err: unknown) =>
      logger.warn(
        { stepId, err: (err as Error)?.message ?? err },
        'unfinished: could not check the workspace for uncommitted work',
      ),
    );
  }
  const unfinishedStop = unfinishedStopOf(outcome);
  const unfinished =
    // A branch-update run has no task to continue: its own path handles a stop.
    unfinishedStop &&
    !branchUpdate &&
    agentWritesCode(agentDef.kind, agentDef.skills) &&
    executor !== 'agent' &&
    !stubMode
      ? await saveUnfinishedStepWork({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          stepId,
          agentKind: agentDef.kind,
          stop: unfinishedStop,
          transcript: outcome.transcript,
          workspacePath,
          isDryRun: dryRun,
          eventlog,
          logger,
          commitGuard: (paths: string[]) => {
            const blocked = policy.hardBlockedPaths(paths);
            if (blocked.length > 0) {
              throw new ValidationError(
                `commit refused: hard-blocked paths staged: ${blocked.slice(0, 5).join(', ')}`,
              );
            }
          },
        }).catch((err: unknown) => {
          logger.warn(
            { stepId, err: (err as Error)?.message ?? err },
            'unfinished: saving the step work failed',
          );
          return null;
        })
      : null;

  // The org's monthly spend limit was reached mid-step (#888). The
  // reason already carries the `org_spend_limit_reached` prefix the
  // orchestrator fails the run on; close what the run opened, as for
  // the whole-run cap. Unfinished work saved above stays open as a
  // held draft instead.
  const orgLimitStop = outcome.kind === 'budget_exhausted' && isOrgSpendLimitStop(outcome.reason);
  if (orgLimitStop && !unfinished) {
    await closeRunChangesetsForBudget({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      vcs,
      reason: outcome.reason!,
      eventlog,
      logger,
      kind: ORG_SPEND_LIMIT_REACHED,
    });
  }

  // Whole-run cap hit mid-step: the step's budget was the run's
  // remaining budget and it ran out. Rename the reason so the
  // orchestrator fails the run, and close what the run opened. The
  // transcript is still persisted below.
  if (outcome.kind === 'budget_exhausted' && runCap && !orgLimitStop) {
    const spent = await loadRunSpend(organizationId, runId);
    const bound =
      outcome.reason === 'usd' ? runCapBinding.usd : outcome.reason === 'tokens' ? runCapBinding.tokens : false;
    if (bound || runBudgetReached(runCap, spent)) {
      outcome.reason = runBudgetStopReason(runCapLabel, runCap, spent);
      // Unfinished work saved above stays open as a held draft.
      if (!unfinished) {
        await closeRunChangesetsForBudget({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          vcs,
          reason: outcome.reason,
          eventlog,
          logger,
        });
      }
    }
  }

  // Coder agents (#333) get an out-of-scope edit guard. After the
  // step finishes, we compare the file paths touched by any changesets
  // produced in this run against the planner's "Files to touch" list.
  // Out-of-scope paths emit an AGENT_DECISION event so the reviewer
  // agent (this issue) can pick it up via synthesizeAgentInput's
  // outOfScopeHints field.
  if (agentDef.kind === CODER_AGENT_KIND && outcome.kind === 'completed') {
    await emitOutOfScopeIfAny({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      stepId,
      agentKind: agentDef.kind,
      eventlog,
    });
    // Demo-mode synthesis (#373). The stub coder doesn't invoke
    // `repo.write_file` / `repo.git.commit`, so no Changeset row gets
    // created via the normal skill path. Without one, the careful
    // flow advances past the Coder with nothing for the Reviewer to
    // look at and nothing for the human reviewer to see in the
    // Changesets list. Synthesize a placeholder here so demo runs
    // produce visible artifacts. Activated by either AGENT_STUB
    // (existing e2e gate) or DEMO_MODE (#374) — they share a
    // backend.
    if (
      process.env.MERGECREW_AGENT_STUB === '1' ||
      process.env.MERGECREW_DEMO_MODE === '1'
    ) {
      await synthesizeStubChangeset({
        organizationId,
        projectId,
        runId,
        workflowRunId,
        stepId,
        eventlog,
      });
    }
  }

  // Reviewer agents (#334) emit REVIEW_APPROVED or
  // REVIEW_CHANGES_REQUESTED based on parsing the structured verdict
  // out of the agent's final text message. Malformed output is
  // treated as request_changes so a parser failure can't accidentally
  // approve a bad diff. The graph wiring that consumes these events
  // to drive the planner → coder → reviewer loop lives in #336.
  if (
    agentDef.kind === REVIEWER_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string'
  ) {
    const parsed = parseReviewerVerdict(outcome.output);
    const verdict = parsed?.verdict ?? 'request_changes';
    // When the parser bails the safe default is `request_changes`, but
    // returning an empty reasoning makes the coder retry blind. Pass the
    // raw reviewer text through (truncated) so the retry has substance
    // to work from — without it the review→code loop dead-spirals at
    // the cap with no actual feedback.
    const reasoning =
      parsed?.reasoning ??
      `reviewer output did not match the expected verdict shape; raw output below:\n\n${outcome.output.slice(0, 2000)}`;
    const requestedChanges = parsed?.requestedChanges ?? [];
    await writeStep({ output: { verdict, reasoning, requestedChanges } as any });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: verdict === 'approve' ? 'REVIEW_APPROVED' : 'REVIEW_CHANGES_REQUESTED',
      actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
      payload: { reasoning, requestedChanges },
    });

    // Post the reviewer agent's verdict as a native PR review (#420, V2.al)
    // and, on approve, flip the draft to ready-for-review. Best-effort:
    // a failure here is logged but never blocks run progression. We only
    // act when there's a connected GitHub repo and the changeset has a
    // PR — the dry-run / local-adapter / no-PR-yet paths all short-circuit
    // here automatically.
    if (vcs) {
      try {
        const repo = await withTenant(organizationId, (tx) =>
          tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
        );
        // A branch update reviews the pull request of an earlier run.
        const cs = await withTenant(organizationId, (tx) =>
          tx.changeset.findFirst({
            where: branchUpdate
              ? { id: branchUpdate.changesetId, projectId, prNumber: { not: null } }
              : { dailyRunId: runId, prNumber: { not: null } },
            orderBy: { updatedAt: 'desc' },
            select: { id: true, prNumber: true, prUrl: true, branch: true },
          }),
        );
        if (repo && cs?.prNumber) {
          const repoRef = {
            installationId: repo.installationId,
            repoId: repo.repoId ?? undefined,
            repoFullName: repo.repoFullName,
            defaultBranch: effectiveBaseBranch(repo),
          };
          const reviewedSha =
            executor === 'agent' ? null : await branchHeadSha(workspacePath, cs.branch);
          const reviewBody =
            verdict === 'approve'
              ? reasoning
              : reasoning +
                (requestedChanges.length > 0
                  ? '\n\n**Requested changes:**\n' +
                    requestedChanges.map((c) => `- ${c}`).join('\n')
                  : '');
          // Reviewer text is LLM output over tenant content: refuse to
          // publish it if it carries secret material.
          assertNoSecrets(reviewBody, 'PR review');
          const prNumber = cs.prNumber;
          const event = verdict === 'approve' ? 'approve' : 'request_changes';
          await vcs.postReview(repoRef, prNumber, { event, body: reviewBody }).catch(async (err: unknown) => {
            // GitHub refuses APPROVE / REQUEST_CHANGES from the account that
            // opened the PR, which is always our App. Keep the verdict on the
            // PR as a comment review, and still mark an approved PR ready
            // below: the verdict is ours, not GitHub's.
            logger.info(
              { err: (err as Error)?.message ?? err, prNumber },
              'review: verdict review refused, posting it as a comment',
            );
            const label = verdict === 'approve' ? 'Approved' : 'Changes requested';
            await vcs.postReview(repoRef, prNumber, {
              event: 'comment',
              body: `**Mergecrew ${agentRef === 'reviewer' ? 'reviewer' : agentRef}: ${label}**\n\n${reviewBody}`,
            });
          });
          // Specialist reviewers: the PR is ready only once every
          // applicable reviewer of the workflow approved this diff.
          const readiness =
            verdict === 'approve'
              ? await allApplicableReviewersApproved({
                  organizationId,
                  workflowRunId,
                  agentRef,
                  cfg,
                  changedPaths:
                    executor === 'agent'
                      ? null
                      : await changedPathsForRun({
                          organizationId,
                          projectId,
                          runId,
                          workspacePath,
                          branch: branchUpdate?.branch,
                        }),
                })
              : { ready: false, pending: [] as string[] };
          if (verdict === 'approve' && !readiness.ready) {
            logger.info(
              { prNumber, pendingReviewers: readiness.pending },
              'review: approved, but other applicable reviewers still have to approve; PR stays draft',
            );
          }
          if (verdict === 'approve' && readiness.ready) {
            await vcs.markReadyForReview(repoRef, cs.prNumber).catch((err: unknown) => {
              // Already-ready PRs throw from the GraphQL mutation; that's
              // not an error, just a no-op state. Log at info, not warn.
              logger.info(
                { err: (err as Error)?.message ?? err, prNumber: cs.prNumber },
                'review: markReadyForReview returned non-fatal error (PR may already be ready)',
              );
            });
          }
          await eventlog.emit({
            organizationId,
            projectId,
            dailyRunId: runId,
            workflowRunId,
            agentStepId: stepId,
            changesetId: cs.id,
            type: 'CHANGESET_REVIEW_POSTED',
            actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
            payload: {
              prNumber: cs.prNumber,
              prUrl: cs.prUrl,
              verdict,
              agentRef,
              flippedToReady: verdict === 'approve' && readiness.ready,
              ...(readiness.pending.length > 0 ? { pendingReviewers: readiness.pending } : {}),
              // The commit this verdict is about: auto-merge only merges
              // a PR whose head is still this commit.
              ...(reviewedSha ? { headSha: reviewedSha } : {}),
            },
          });
        }
      } catch (err: unknown) {
        logger.warn(
          { err: (err as Error)?.message ?? err, runId },
          'review: failed to post reviewer verdict to PR; agent loop continues',
        );
      }
    }
  }

  // Planner agents (#332) persist their final markdown plan on
  // agent_steps.output and emit PLAN_PROPOSED so downstream agents
  // (coder, reviewer) and the timeline UI can consume it. We only
  // persist on a clean `completed` outcome — partial outcomes
  // (failed/budget_exhausted/cancelled) leave the field null because
  // a truncated plan is worse than no plan for the coder's purposes.
  //
  // Discovery mode (#492) splits the path: the planner produced three
  // candidate directions, not a plan. Persist `{ mode: 'discovery',
  // directions }` instead of `{ planMarkdown }` and emit
  // PLANNER_DIRECTIONS_PROPOSED. The orchestrator routes on
  // `output.mode === 'discovery'` to terminate the chain.
  //
  // Backlog mode records `{ mode: 'backlog', issues, markdown }` on any
  // clean finish, even an empty final message: the orchestrator ends the
  // run on that mode, so no Coder / engineer runs after it.
  if (backlogMode && outcome.kind === 'completed') {
    const markdown = typeof outcome.output === 'string' ? outcome.output.trim() : '';
    const output = await finishBacklogModeStep({ organizationId, runId, stepId, markdown });
    await writeStep({ output: output as any });
  } else if (
    agentDef.kind === PLANNER_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string' &&
    outcome.output.trim().length > 0
  ) {
    const markdown = outcome.output.trim();
    if (isPlannerDiscovery) {
      const directions = parsePlannerDirections(markdown);
      await writeStep({ output: { mode: 'discovery', directions, markdown } as any });
      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        type: 'PLANNER_DIRECTIONS_PROPOSED',
        actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
        payload: { directions, markdown },
      });
    } else {
      const planMarkdown = markdown;
      await writeStep({ output: { planMarkdown } as any });
      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        type: 'PLAN_PROPOSED',
        actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
        payload: { planMarkdown },
      });
    }
  }

  // PM agent post-process (#517, V2.af roster). Parse the spec markdown
  // into the structured shape the engineer agents consume, persist on
  // agent_steps.output, and emit PM_SPEC_PROPOSED. A `SPEC_GAP` output
  // (PM couldn't scope the intent) parses to null — we still persist
  // the raw markdown so the run-detail UI can render what PM said and
  // the operator sees why the chain stopped advancing.
  if (
    agentDef.kind === PM_AGENT_KIND &&
    !backlogMode &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string' &&
    outcome.output.trim().length > 0
  ) {
    const markdown = outcome.output.trim();
    const spec: ParsedPmSpec | null = parsePmSpec(markdown);
    const sourceIntentId =
      typeof initialInput === 'object' && initialInput !== null
        ? (initialInput as { intent?: { id?: string } }).intent?.id
        : undefined;
    await writeStep({ output: { spec, markdown, sourceIntentId } as any });
    if (spec) {
      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        type: 'PM_SPEC_PROPOSED',
        actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
        payload: { spec, sourceIntentId },
      });
    } else {
      // Parser bailed — most likely a `SPEC_GAP:` response. Surface as
      // a step failure so the orchestrator stops dispatching engineers
      // against an empty spec. The raw markdown is on `output.markdown`
      // for the operator to read in the UI.
      logger.info(
        { stepId, sourceIntentId },
        'pm: spec parser returned null — likely SPEC_GAP; engineers will not be dispatched',
      );
      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        type: 'AGENT_STEP_FAILED',
        actor: { kind: 'system' },
        payload: {
          reason: 'spec_gap',
          agentRef,
          sourceIntentId,
          message: markdown.slice(0, 1000),
        },
      });
    }
  }

  // QA agent post-process (#520, V2.af roster). Parse the structured
  // verdict out of the agent's final text, persist it on
  // `agent_steps.output` (the orchestrator's dispatchGraphNext already
  // reads `output.verdict` to route tests_pass → deploy_dev vs.
  // tests_fail → pm), and emit QA_VERDICT for the timeline. A parser
  // failure resolves to `tests_fail` with the raw output passed
  // through as the summary so the loop-back has substance to work
  // from — same defensive default as the reviewer parser.
  if (
    agentDef.kind === QA_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string'
  ) {
    const parsed = parseQaVerdict(outcome.output);
    const verdict: 'tests_pass' | 'tests_fail' | 'tests_skipped' =
      parsed?.verdict ?? 'tests_fail';
    const summary =
      parsed?.summary ??
      `qa output did not match the expected verdict shape; raw output below:\n\n${outcome.output.slice(0, 2000)}`;
    const failureExcerpts = parsed?.failureExcerpts ?? [];
    await writeStep({ output: { verdict, summary, failureExcerpts } as any });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'QA_VERDICT',
      actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
      payload: { verdict, summary, failureExcerpts },
    });
  }

  // DesignReviewer post-process (#522, V2.af roster). Parse the
  // structured visual-review verdict, persist on agent_steps.output,
  // and emit DESIGN_REVIEW_VERDICT. A parser failure resolves to the
  // no-vision fallback — `looks_correct` with a `vision not available`
  // finding — so a malformed output doesn't surface a false-positive
  // regression chip on the run-detail UI.
  if (
    agentDef.kind === DESIGN_REVIEWER_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string'
  ) {
    const parsed = parseDesignReviewVerdict(outcome.output);
    const verdict: 'looks_correct' | 'visual_regression' = parsed?.verdict ?? 'looks_correct';
    const screenshotUrl = parsed?.screenshotUrl ?? '';
    const findings = parsed?.findings ?? (parsed ? [] : ['vision not available']);
    await writeStep({ output: { verdict, screenshotUrl, findings } as any });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'DESIGN_REVIEW_VERDICT',
      actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
      payload: { verdict, screenshotUrl, findings },
    });
  }

  // Observation post-process (#523, V2.af roster). Parse the
  // structured smoke-check report, persist on agent_steps.output,
  // and emit OBSERVATION_REPORT. A parser failure resolves to the
  // no-deploy fallback (`healthy` + zeros + `no dev deploy`) so a
  // malformed agent reply doesn't false-positive a rollback intent.
  if (
    agentDef.kind === OBSERVATION_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string'
  ) {
    const parsed = parseObservationReport(outcome.output);
    const verdict: 'healthy' | 'unhealthy' = parsed?.verdict ?? 'healthy';
    const statusCode = parsed?.statusCode ?? 0;
    const latencyMs = parsed?.latencyMs ?? 0;
    const findings = parsed?.findings ?? (parsed ? [] : ['no dev deploy']);
    await writeStep({ output: { verdict, statusCode, latencyMs, findings } as any });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'OBSERVATION_REPORT',
      actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
      payload: { verdict, statusCode, latencyMs, findings },
    });
  }

  // BugTriage post-process (#524, V2.af roster). Parse the JSON
  // report, create one intent_inbox_item per intent (with a
  // sourceKey of `bug-triage:<fingerprint>` for cross-run dedup),
  // persist the report on agent_steps.output, and emit
  // BUG_TRIAGE_REPORT. Same defensive default as the other
  // observation-stage post-processes: parser failure → zero-intent
  // report so a malformed agent reply doesn't silently dead-end.
  if (
    agentDef.kind === BUG_TRIAGE_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string'
  ) {
    const parsed = parseBugTriageReport(outcome.output);
    const errorsScanned = parsed?.scanned ?? 0;
    const intentIds: string[] = [];
    if (parsed) {
      for (const intent of parsed.intents) {
        // sourceKey-based dedup: if a queued intent for this
        // fingerprint already exists in this project, skip it.
        // Prevents tomorrow's BugTriage from re-filing the same
        // fingerprint the operator hasn't picked up yet. The
        // agent's memory-based dedup covers the common case; this
        // is the defense-in-depth check.
        const sourceKey = intent.fingerprint
          ? `bug-triage:${intent.fingerprint}`
          : null;
        if (sourceKey) {
          const existing = await withTenant(organizationId, (tx) =>
            tx.intentInboxItem.findFirst({
              where: { projectId, sourceKey, status: 'queued' },
              select: { id: true },
            }),
          );
          if (existing) continue;
        }
        const body = intent.body
          ? `${intent.title}\n\n${intent.body}`
          : intent.title;
        const row = await withTenant(organizationId, (tx) =>
          tx.intentInboxItem.create({
            data: {
              organizationId,
              projectId,
              body,
              sourceKey,
              status: 'queued',
            },
            select: { id: true },
          }),
        );
        intentIds.push(row.id);
      }
    }
    await writeStep({
      output: {
        errorsScanned,
        intentsQueued: intentIds.length,
        intentIds,
      } as any,
    });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'BUG_TRIAGE_REPORT',
      actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
      payload: {
        errorsScanned,
        intentsQueued: intentIds.length,
        intentIds,
      },
    });
  }

  // DocWriter post-process (#525, V2.af roster). Parse the structured
  // report, persist on agent_steps.output, and emit DOC_WRITER_REPORT.
  // The actual docs edits live on the sibling commit the agent
  // produced via `repo.write_file`; ensureChangesetForCommit records
  // the commit separately. Parser failure resolves to a no-op so a
  // malformed agent reply doesn't false-positive a `docs_updated`
  // signal on the timeline.
  if (
    agentDef.kind === DOC_WRITER_AGENT_KIND &&
    outcome.kind === 'completed' &&
    typeof outcome.output === 'string'
  ) {
    const parsed = parseDocWriterReport(outcome.output);
    const verdict: 'docs_updated' | 'no_op' = parsed?.verdict ?? 'no_op';
    const filesChanged = parsed?.filesChanged ?? [];
    const summary = parsed?.summary ?? '';
    await writeStep({ output: { verdict, filesChanged, summary } as any });
    await eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      agentStepId: stepId,
      type: 'DOC_WRITER_REPORT',
      actor: { kind: 'agent', id: stepId, agentKind: agentDef.kind },
      payload: { verdict, filesChanged, summary },
    });
  }

  // After the loop: open PRs for any active changesets that don't have one
  // yet. Best-effort — failures log + leave the changeset in its current
  // status so a follow-up step or human can retry.
  //
  // Dry-run (#284) short-circuits the push/PR/deploy branches: the
  // changeset row still exists (with `isDryRun = true`) and its diff is
  // visible in the UI, but no remote side-effect fires. To ship it, turn
  // dry run off and run the task again. The dry-run flag on each
  // changeset is enough timeline signal — no extra event emit.
  // Branch update: the Coder finished the merge (or stopped). Push when
  // the gate allows it; record what happened either way, so the
  // orchestrator sends the new head to the reviewers or ends the run.
  if (branchUpdate && agentDef.kind === CODER_AGENT_KIND && outcome.kind === 'completed') {
    await finishBranchUpdateCoder({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      stepId,
      request: branchUpdate,
      coderOutput: outcome.output,
      checks: branchUpdateChecks,
      conflicted: branchUpdateConflicts,
      vcs,
      repo: await fetchConnectedRepo(),
      workspacePath,
      eventlog,
      logger,
      writeOutput: (output) => writeStep({ output: output as any }),
    });
  }

  if (
    !branchUpdate &&
    !dryRun &&
    vcs &&
    ((outcome.kind !== 'failed' && outcome.kind !== 'budget_exhausted') || unfinished)
  ) {
    // When the lifecycle includes a Reviewer agent (#420, V2.al), the
    // runner opens the PR as draft and only flips to ready-for-review
    // after the reviewer agent approves. Detected by scanning the
    // lifecycle's agents map for any AgentDefinition with kind ===
    // 'Reviewer' — works for both stock and operator-defined lifecycles.
    const hasReviewerInLifecycle = Object.values(cfg.agents ?? {}).some(
      (a) => (a as AgentDefinition).kind === REVIEWER_AGENT_KIND,
    );
    await openPendingChangesetPrs({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      vcs,
      workspacePath,
      eventlog,
      logger,
      hasReviewerInLifecycle,
      unfinished: unfinished?.save ?? null,
      // A code-writing step that finished takes the "unfinished" hold
      // off work it continued from an earlier run.
      finishesUnfinished:
        outcome.kind === 'completed' && agentWritesCode(agentDef.kind, agentDef.skills),
    });
  }
  if (unfinished && unfinishedStop) {
    await afterUnfinishedSave({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      stepId,
      agentKind: agentDef.kind,
      stop: unfinishedStop,
      commit: unfinished.commit,
      eventlog,
      logger,
    }).catch((err: unknown) =>
      logger.warn(
        { stepId, err: (err as Error)?.message ?? err },
        'unfinished: queueing the continuation failed',
      ),
    );
  }

  // After PRs are open: trigger the dev-target deploy for each changeset
  // that doesn't already have one. Same best-effort posture as PR opening.
  // Skipped for dry-run runs (no PR means nothing to deploy).
  //
  // Lifecycles with an SRE agent (#521, V2.af roster) own the dev-deploy
  // step explicitly — the SRE post-process below invokes the same helper
  // with the SRE step id stamped on the agent_steps.output row. We skip
  // the auto-trigger here so we don't double-deploy or race with the
  // SRE step's own poll. Careful / fast profiles (no SRE in the
  // lifecycle) fall through to the original behavior.
  const hasSreInLifecycle = Object.values(cfg.agents ?? {}).some(
    (a) => (a as AgentDefinition).kind === SRE_AGENT_KIND,
  );
  if (
    !branchUpdate &&
    !dryRun &&
    !hasSreInLifecycle &&
    deploy &&
    dt &&
    outcome.kind !== 'failed' &&
    outcome.kind !== 'budget_exhausted'
  ) {
    await triggerPendingDevDeploys({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      deploy,
      deployTarget: dt,
      eventlog,
      logger,
      workspacePath,
    });
  }

  // SRE post-process (#521, V2.af roster). On a completed SRE step,
  // invoke the same `triggerPendingDevDeploys` helper the careful/fast
  // profiles run from the auto-trigger above, then persist the
  // resulting deployment shape on the SRE step's output so the run-
  // detail UI + downstream Observation agent can read what deployed.
  // Best-effort: a deploy failure logs + leaves the changeset's
  // status untouched, mirroring the existing helper's behavior.
  if (
    agentDef.kind === SRE_AGENT_KIND &&
    outcome.kind === 'completed' &&
    !dryRun &&
    deploy &&
    dt
  ) {
    await triggerPendingDevDeploys({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      deploy,
      deployTarget: dt,
      eventlog,
      logger,
      workspacePath,
    });
    const dep = await withTenant(organizationId, (tx) =>
      tx.deploy.findFirst({
        where: { projectId, changeset: { dailyRunId: runId } },
        orderBy: { startedAt: 'desc' },
        select: { url: true, status: true, deployTarget: { select: { adapterId: true } } },
      }),
    );
    if (dep) {
      await writeStep({
        output: {
          deployment: {
            adapterId: dep.deployTarget.adapterId,
            url: dep.url,
            status: dep.status,
          },
        } as any,
      });
    }
  }

  // Persist the agent transcript to the configured store (#4). Honored
  // outcomes come from runAgentStep; if no transcript was collected
  // (early policy reject before any LLM call) we skip rather than write
  // an empty blob. The transcript URL is stamped on agent_steps so
  // operators can pull the full trace by step id.
  if (outcome.transcript && outcome.transcript.length > 0) {
    const store = transcriptStoreFromEnv();
    if (store) {
      try {
        // One object per dispatch, so a runner whose step was dispatched
        // again can't overwrite the current dispatch's transcript; the
        // row points at the current one.
        const key = `runs/${runId}/steps/${stepId}-${step.dispatch.generation}.json`;
        const url = await store.put(key, {
          organizationId,
          projectId,
          runId,
          workflowRunId,
          stepId,
          agentRef,
          finishedAt: new Date().toISOString(),
          outcome: {
            kind: outcome.kind,
            reason: outcome.reason,
            toolCallsMade: outcome.toolCallsMade,
            totalTokens: outcome.totalTokens,
          },
          messages: outcome.transcript,
        });
        await writeStep({ transcriptUrl: url });
      } catch (err: any) {
        logger.warn(
          { stepId, err: err?.message ?? err },
          'transcript-store: write failed; agent_steps.transcript_url stays null',
        );
      }
    }
  }

  // Workspace cleanup is run-terminal, not step-terminal — see the
  // `runner.workspace-cleanup` worker. Subsequent steps in this run
  // reuse the same /<workspaceRoot>/<runId>/ tree so the coder can see
  // the planner's branch, the reviewer can see the coder's diff, etc.

  // Stop liveness heartbeat — the step is terminal.
  stopHeartbeat();
  // Unregister from the cancellation coordinator so a stale entry doesn't
  // leak across BullMQ jobs in this process.
  unregisterCancellation?.();
  // Tear the sandbox down. No-op for ProcessDriver; for container drivers
  // (#557) this removes the per-run container. Early returns and
  // exceptions are covered by the guard in `runStep`.
  await driver.stop(sandbox).catch((err: any) =>
    logger.warn({ runId, err: err?.message ?? err }, 'sandbox stop failed'),
  );

  // We export a price helper so the runtime can attach $ to model turns.
  void priceFor;
  void estimateUsd;

  return outcome;
}

/**
 * Local decrypt, for runners that hold KMS_MASTER_KEY (local development,
 * deployments without step credentials). Production runners get the
 * plaintext from the API per step instead (`step-credentials.ts`).
 */
function decryptDevOnly(blob: Uint8Array): string {
  const v = process.env.KMS_MASTER_KEY ?? '';
  const buf = Buffer.from(v.replace(/^base64:/, ''), 'base64');
  if (buf.length !== 32) return '';
  if (blob[0] !== 1) return '';
  let pos = 1;
  const wrapIv = blob.subarray(pos, pos + 12); pos += 12;
  const wrapTag = blob.subarray(pos, pos + 16); pos += 16;
  const wrapped = blob.subarray(pos, pos + 32); pos += 32;
  const iv = blob.subarray(pos, pos + 12); pos += 12;
  const tag = blob.subarray(pos, pos + 16); pos += 16;
  const ct = blob.subarray(pos);
  const wrap = createDecipheriv('aes-256-gcm', buf, wrapIv);
  wrap.setAuthTag(wrapTag);
  const dataKey = Buffer.concat([wrap.update(wrapped), wrap.final()]);
  const dec = createDecipheriv('aes-256-gcm', dataKey, iv);
  dec.setAuthTag(tag);
  const pt = Buffer.concat([dec.update(ct), dec.final()]);
  return pt.toString('utf8');
}

/**
 * Find or create the Changeset row for this run + branch on a successful
 * `repo.git.commit`. Subsequent commits on the same branch update
 * `updatedAt`; a Changeset is keyed on `(dailyRunId, branch)` because a
 * single run may produce multiple feature branches.
 *
 * Title is the commit subject; whyParagraph is the body of a multi-line
 * commit message (lines after a blank line). Status starts at `proposed`;
 * downstream tickets advance through `building → testing → pr_open →
 * dev_deployed`.
 */
async function ensureChangesetForCommit(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  input: { message?: string; type?: string; scope?: string } | null;
  output: { sha?: string; branch?: string; message?: string } | null;
  eventlog: Eventlog;
  isDryRun: boolean;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, input, output, eventlog, isDryRun } = opts;
  const branch = output?.branch;
  if (!branch) return; // detached HEAD or branch lookup failed; skip

  const fullMessage = output?.message ?? input?.message ?? '';
  const { title, whyParagraph } = splitCommitMessage(fullMessage);

  const existing = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({ where: { dailyRunId: runId, branch } }),
  );

  if (existing) {
    await withTenant(organizationId, (tx) =>
      tx.changeset.update({
        where: { id: existing.id },
        data: { updatedAt: new Date() },
      }),
    );
    return;
  }

  const id = `cs-${runId.slice(0, 8)}-${branch.slice(0, 24).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const created = await withTenant(organizationId, (tx) =>
    tx.changeset.create({
      data: {
        id,
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        branch,
        title: title || branch,
        whyParagraph: whyParagraph || null,
        status: 'proposed',
        isDryRun,
      },
    }),
  );
  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    changesetId: created.id,
    type: 'CHANGESET_OPENED',
    actor: { kind: 'system' },
    payload: { branch, sha: output?.sha, title: created.title },
  });
}

/**
 * A code-writing step stopped before it finished (turn limit, tool-call
 * limit, budget). Commit what it left uncommitted (WIP commit on the run
 * branch, same author and safe-git as agent commits, hard-blocked paths
 * refused) and describe the run's changeset for the continuation record.
 * Returns null when the run changed nothing at all.
 */
async function saveUnfinishedStepWork(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentKind: string;
  stop: NonNullable<ReturnType<typeof unfinishedStopOf>>;
  transcript: unknown[] | undefined;
  workspacePath: string;
  isDryRun: boolean;
  eventlog: Eventlog;
  logger: Logger;
  commitGuard: (paths: string[]) => void;
}): Promise<{ save: UnfinishedSave; commit: { sha: string; branch: string } | null } | null> {
  const { organizationId, projectId, runId, workflowRunId, workspacePath, logger } = opts;
  const message = unfinishedCommitMessage(opts.stop);
  let commit: { sha: string; branch: string } | null = null;
  try {
    commit = await commitUnfinishedWork({
      workspacePath,
      runBranch: runBranchName(runId),
      organizationId,
      message,
      guardStagedPaths: opts.commitGuard,
    });
  } catch (err) {
    logger.warn(
      { runId, stepId: opts.stepId, err: (err as Error)?.message ?? err },
      'unfinished: could not commit the uncommitted work',
    );
  }
  if (commit) {
    await ensureChangesetForCommit({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      input: { message },
      output: { sha: commit.sha, branch: commit.branch, message },
      eventlog: opts.eventlog,
      isDryRun: opts.isDryRun,
    });
    // A changeset the WIP commit created is named after the run's task.
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { taskTitle: true } }),
    );
    await withTenant(organizationId, (tx) =>
      tx.changeset.updateMany({
        where: { dailyRunId: runId, branch: commit!.branch, title: message },
        data: { title: run?.taskTitle?.trim() || 'Work in progress' },
      }),
    );
  }
  const cs = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({
      where: {
        dailyRunId: runId,
        status: {
          in: ['proposed', 'building', 'testing', 'tests_failed', 'pr_open', 'dev_deployed'],
        },
      },
      orderBy: { updatedAt: 'desc' },
      select: { branch: true },
    }),
  );
  if (!cs) return null;
  const repo = await withTenant(organizationId, (tx) =>
    tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
  );
  const stats = repo
    ? await getLocalBranchStats(workspacePath, cs.branch, effectiveBaseBranch(repo))
    : [];
  return {
    commit,
    save: {
      stop: opts.stop,
      agentKind: opts.agentKind,
      stepId: opts.stepId,
      summary: summarizeDiff(stats),
      notes: lastAgentNotes(opts.transcript),
    },
  };
}

/**
 * Hold a changeset that is over the blast-radius size caps: its PR stays
 * open (as a draft) and an approval request (`blast_radius`) keeps
 * auto-merge off it until a person approves. One open request per
 * changeset.
 */
async function holdOversizeChangeset(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  cs: { id: string };
  prNumber: number;
  prUrl: string | null;
  verdict: Extract<ReturnType<typeof checkBlastRadius>, { ok: false }>;
  eventlog: Eventlog;
  logger: Logger;
}): Promise<void> {
  const {
    organizationId,
    projectId,
    runId,
    workflowRunId,
    cs,
    prNumber,
    prUrl,
    verdict,
    eventlog,
    logger,
  } = opts;
  const pending = await withTenant(organizationId, (tx) =>
    tx.approvalRequest.count({
      where: { changesetId: cs.id, reason: 'blast_radius', resolvedAt: null },
    }),
  );
  if (pending > 0) return;
  await withTenant(organizationId, (tx) =>
    tx.approvalRequest.create({
      data: {
        organizationId,
        projectId,
        workflowRunId,
        changesetId: cs.id,
        reason: 'blast_radius',
        details: {
          filesChanged: verdict.filesChanged,
          linesChanged: verdict.linesChanged,
          maxFilesChanged: verdict.maxFilesChanged,
          maxLinesChanged: verdict.maxLinesChanged,
          prNumber,
          prUrl,
        } as any,
        requiredRole: 'operator',
      },
    }),
  );
  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    changesetId: cs.id,
    type: 'CHANGESET_FLAGGED',
    actor: { kind: 'system' },
    payload: {
      reason: 'blast_radius',
      filesChanged: verdict.filesChanged,
      linesChanged: verdict.linesChanged,
      held: true,
      prNumber,
    },
  });
  logger.info(
    {
      changesetId: cs.id,
      filesChanged: verdict.filesChanged,
      linesChanged: verdict.linesChanged,
      prNumber,
    },
    'blast-radius: over the size caps; PR kept open as a draft, held for approval',
  );
}

/** Save the patch of a changeset that won't be pushed; its URL, or null. */
async function keepUnpushedPatch(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  cs: { id: string; branch: string };
  workspacePath: string;
  baseBranch: string;
  logger: Logger;
}): Promise<string | null> {
  const { organizationId, projectId, runId, cs, workspacePath, baseBranch, logger } = opts;
  const store = transcriptStoreFromEnv();
  if (!store) return null;
  try {
    const patch = await gitDiffPatch(workspacePath, baseBranch, cs.branch);
    return await store.put(`runs/${runId}/changesets/${cs.id}.patch.json`, {
      organizationId,
      projectId,
      runId,
      changesetId: cs.id,
      branch: cs.branch,
      patch,
    });
  } catch (err: any) {
    logger.warn(
      { changesetId: cs.id, err: err?.message ?? err },
      'blocked changeset: could not keep its patch',
    );
    return null;
  }
}

/**
 * After an agent step completes, push every still-open changeset's branch
 * and open a PR for it. A changeset whose PR is already open gets its
 * branch pushed again (same gates), so commits from later Coder rounds
 * (review fixes) reach the PR; its risk score is recomputed. Failures are
 * logged and don't abort the rest of the run.
 */
async function openPendingChangesetPrs(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  vcs: VcsProvider;
  workspacePath: string;
  eventlog: Eventlog;
  logger: Logger;
  /**
   * True when the run's lifecycle defines a Reviewer agent (#420, V2.al).
   * When set, the PR is opened as a draft regardless of test status; the
   * runner flips it to ready-for-review after the reviewer agent approves.
   */
  hasReviewerInLifecycle?: boolean;
  /**
   * The step ran out before it finished (see saveUnfinishedStepWork):
   * every changeset goes out as a draft titled "Unfinished: …", held by
   * an `unfinished` approval request, and is never auto-promoted.
   */
  unfinished?: UnfinishedSave | null;
  /**
   * A code-writing step finished: a changeset it continued from an
   * earlier run's unfinished work loses the hold and the title prefix
   * (and leaves draft when nothing else keeps it there).
   */
  finishesUnfinished?: boolean;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, vcs, workspacePath, eventlog, logger, hasReviewerInLifecycle } = opts;
  const unfinished = opts.unfinished ?? null;

  const repo = await withTenant(organizationId, (tx) =>
    tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
  );
  if (!repo) return;

  const limits = await loadBlastRadiusLimits(organizationId, projectId);
  const riskConfig = await loadRiskScoreConfig(organizationId, projectId);

  const changesets = await withTenant(organizationId, (tx) =>
    tx.changeset.findMany({
      where: {
        dailyRunId: runId,
        OR: [
          { prNumber: null, status: { in: ['proposed', 'building', 'testing', 'tests_failed'] } },
          { prNumber: { not: null }, status: { in: ['tests_failed', 'pr_open', 'dev_deployed'] } },
        ],
      },
    }),
  );
  if (changesets.length === 0) return;

  // Tasks this run took that came from issues on this repo: the PR closes them.
  const issueTasks = await withTenant(organizationId, (tx) =>
    tx.intentInboxItem.findMany({
      where: { pickedUpRunId: runId, sourceKey: { startsWith: 'github:issue:' } },
      select: { sourceKey: true },
    }),
  );
  const closesIssues = issuesClosedByRun(
    issueTasks.map((i) => i.sourceKey),
    repo.repoFullName,
  );
  // With a tracker runs use (GitHub Issues), follow-ups belong in issues:
  // flag edits to backlog / TODO / roadmap files for reviewers in the PR body.
  const hasTracker =
    (await withTenant(organizationId, (tx) =>
      tx.trackerTarget.count({
        where: { projectId, disabledAt: null, adapterId: 'github-issues' },
      }),
    )) > 0;

  // For branch-per-env teams the integration branch differs from
  // GitHub's reported default; effectiveBaseBranch() coalesces #469.
  const baseBranch = effectiveBaseBranch(repo);
  const repoRef = {
    installationId: repo.installationId,
    repoId: repo.repoId ?? undefined,
    repoFullName: repo.repoFullName,
    defaultBranch: baseBranch,
  };

  for (const cs of changesets) {
    try {
      // Blast-radius gate (#285). Compare branch vs default-branch in
      // the local workspace before pushing. A change over the size caps
      // is still pushed and gets a draft PR, held by an approval request
      // (auto-merge never merges it): the work is never lost. Only a hit
      // on a denied path (CI, deploy, infra) blocks the push; its patch
      // is kept in the transcript store for a person to look at.
      const stats = await getLocalBranchStats(workspacePath, cs.branch, baseBranch);
      const verdict = checkBlastRadius({ files: stats }, limits);
      const oversize = !verdict.ok && verdict.deniedHits.length === 0 ? verdict : null;
      if (!verdict.ok && !oversize) {
        const patchUrl = await keepUnpushedPatch({
          organizationId,
          projectId,
          runId,
          cs,
          workspacePath,
          baseBranch,
          logger,
        });
        await withTenant(organizationId, (tx) =>
          tx.changeset.update({
            where: { id: cs.id },
            data: {
              status: 'blocked',
              blockedReason: {
                kind: 'blast_radius',
                filesChanged: verdict.filesChanged,
                linesChanged: verdict.linesChanged,
                maxFilesChanged: verdict.maxFilesChanged,
                maxLinesChanged: verdict.maxLinesChanged,
                filesOverLimit: verdict.filesOverLimit,
                linesOverLimit: verdict.linesOverLimit,
                deniedHits: verdict.deniedHits,
                ...(patchUrl ? { patchUrl } : {}),
              } as any,
              updatedAt: new Date(),
            },
          }),
        );
        await eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          changesetId: cs.id,
          type: 'CHANGESET_FLAGGED',
          actor: { kind: 'system' },
          payload: {
            reason: 'blast_radius',
            filesChanged: verdict.filesChanged,
            linesChanged: verdict.linesChanged,
            deniedHits: verdict.deniedHits,
          },
        });
        logger.info(
          { changesetId: cs.id, deniedHits: verdict.deniedHits },
          'blast-radius: denied path; blocking changeset, patch kept, skipping push',
        );
        continue;
      }

      const body = buildPrBody(cs, closesIssues, {
        backlogFiles: hasTracker ? backlogFileEdits(stats.map((f) => f.path)) : [],
      });
      const prTitle = unfinished ? unfinishedPrTitle(cs.title) : cs.title;
      // Outbound secret scan before anything leaves: PR title / body,
      // branch name and every added line of the diff. Fails closed.
      const leaks = await scanChangesetBeforePush({
        workspacePath,
        branch: cs.branch,
        baseBranch,
        title: prTitle,
        body,
      });
      if (leaks.length > 0) {
        const kinds = [...new Set(leaks.map((l) => l.kind))];
        await withTenant(organizationId, (tx) =>
          tx.changeset.update({
            where: { id: cs.id },
            data: {
              status: 'blocked',
              blockedReason: { kind: 'outbound_secret', kinds, locations: [...new Set(leaks.map((l) => l.location))] } as any,
              updatedAt: new Date(),
            },
          }),
        );
        await eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          changesetId: cs.id,
          type: 'CHANGESET_FLAGGED',
          actor: { kind: 'system' },
          payload: { reason: 'outbound_secret', kinds },
        });
        logger.warn({ changesetId: cs.id, kinds }, 'outbound secret scan: blocking changeset; skipping push');
        continue;
      }
      // Explicit refspec to `mergecrew/…` only; the base / default branch
      // and protected names are refused; auth is per invocation.
      await vcs.push(workspacePath, cs.branch, repoRef, {
        protectedBranches: [baseBranch, repo.defaultBranch],
      });
      if (oversize && cs.prNumber != null) {
        await holdOversizeChangeset({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          cs,
          prNumber: cs.prNumber,
          prUrl: cs.prUrl,
          verdict: oversize,
          eventlog,
          logger,
        });
      }
      if (unfinished && cs.prNumber != null) {
        await holdUnfinishedChangeset({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          cs,
          prNumber: cs.prNumber,
          prUrl: cs.prUrl,
          save: unfinished,
          eventlog,
          logger,
        });
        // An open PR can't be turned back into a draft; the title and the
        // hold say it is unfinished.
        await vcs
          .updatePullRequestTitle?.(repoRef, cs.prNumber, prTitle)
          .catch((err: unknown) =>
            logger.info(
              { changesetId: cs.id, err: (err as Error)?.message ?? err },
              'unfinished: PR title not updated',
            ),
          );
      } else if (opts.finishesUnfinished && cs.prNumber != null) {
        const finished = await resolveUnfinishedHold({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          changesetId: cs.id,
          eventlog,
        });
        if (finished) {
          await vcs
            .updatePullRequestTitle?.(repoRef, cs.prNumber, finishedPrTitle(cs.title))
            .catch((err: unknown) =>
              logger.info(
                { changesetId: cs.id, err: (err as Error)?.message ?? err },
                'unfinished: PR title not updated',
              ),
            );
          // Drafts only for the usual reasons now: a Reviewer flips it
          // after approving, failing tests and oversize keep it.
          if (!hasReviewerInLifecycle && !oversize && cs.status !== 'tests_failed') {
            await vcs
              .markReadyForReview(repoRef, cs.prNumber)
              .catch((err: unknown) =>
                logger.info(
                  { changesetId: cs.id, err: (err as Error)?.message ?? err },
                  'unfinished: markReadyForReview failed',
                ),
              );
          }
        }
      }
      if (cs.prNumber != null) {
        // PR already open: the push above brought it up to date (a no-op
        // when nothing new was committed). Keep its risk score current.
        const updated = computeRiskScore({ files: stats }, riskConfig.sensitivePaths);
        await withTenant(organizationId, (tx) =>
          tx.changeset.update({
            where: { id: cs.id },
            data: {
              riskScore: updated.score,
              riskScoreBreakdown: {
                filesChanged: updated.filesChanged,
                linesChanged: updated.linesChanged,
                sensitiveHits: updated.sensitiveHits,
              } as any,
              updatedAt: new Date(),
            },
          }),
        );
        continue;
      }
      const pr = await vcs.openPullRequest(repoRef, {
        head: cs.branch,
        base: baseBranch,
        title: prTitle,
        body,
        // Draft when tests failed (original behavior) OR when the
        // lifecycle has a Reviewer agent (#420, V2.al). In the latter
        // case, the runner flips the PR to ready-for-review after the
        // reviewer approves; a human sees an honest "agent reviewed,
        // approved" signal instead of a non-reviewed PR sitting open.
        draft:
          cs.status === 'tests_failed' || !!hasReviewerInLifecycle || !!oversize || !!unfinished,
      });
      // #193: compute a risk chip from PR file stats + test summary so
      // reviewers see at a glance how much attention the change needs.
      // Best-effort — a fetch failure leaves the chip null and the UI
      // defaults to 'low'.
      let riskChip: RiskLevel | null = null;
      try {
        const files = await vcs.getPullRequestFiles(repoRef, pr.number);
        riskChip = computeRiskChip(files, cs.testSummary);
      } catch (riskErr: any) {
        logger.warn(
          { changesetId: cs.id, err: riskErr?.message ?? riskErr },
          'risk-chip: file fetch failed; leaving chip null',
        );
      }
      await withTenant(organizationId, (tx) =>
        tx.changeset.update({
          where: { id: cs.id },
          data: {
            prNumber: pr.number,
            prUrl: pr.url,
            riskChip,
            status: cs.status === 'tests_failed' ? cs.status : 'pr_open',
            updatedAt: new Date(),
          },
        }),
      );
      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        changesetId: cs.id,
        type: 'CHANGESET_OPENED',
        actor: { kind: 'system' },
        payload: { prNumber: pr.number, prUrl: pr.url, branch: cs.branch },
      });

      if (oversize) {
        await holdOversizeChangeset({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          cs,
          prNumber: pr.number,
          prUrl: pr.url,
          verdict: oversize,
          eventlog,
          logger,
        });
      }
      if (unfinished) {
        await holdUnfinishedChangeset({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          cs,
          prNumber: pr.number,
          prUrl: pr.url,
          save: unfinished,
          eventlog,
          logger,
        });
      }

      // Risk-score gate (#286). Reuses the same `stats` we computed for
      // blast-radius — no extra git work. A score over the threshold
      // suppresses auto-promote (regardless of rules) and lands an
      // ApprovalRequest on the inbox with the breakdown verbatim.
      const breakdown = computeRiskScore({ files: stats }, riskConfig.sensitivePaths);
      await withTenant(organizationId, (tx) =>
        tx.changeset.update({
          where: { id: cs.id },
          data: {
            riskScore: breakdown.score,
            riskScoreBreakdown: {
              filesChanged: breakdown.filesChanged,
              linesChanged: breakdown.linesChanged,
              sensitiveHits: breakdown.sensitiveHits,
            } as any,
          },
        }),
      );
      const needsApproval = breakdown.score > riskConfig.autoMergeThreshold;
      if (needsApproval) {
        await withTenant(organizationId, (tx) =>
          tx.approvalRequest.create({
            data: {
              organizationId,
              projectId,
              workflowRunId,
              changesetId: cs.id,
              reason: 'risk_score_high',
              details: {
                score: breakdown.score,
                threshold: riskConfig.autoMergeThreshold,
                filesChanged: breakdown.filesChanged,
                linesChanged: breakdown.linesChanged,
                sensitiveHits: breakdown.sensitiveHits,
                prNumber: pr.number,
                prUrl: pr.url,
              } as any,
              requiredRole: 'operator',
            },
          }),
        );
        await eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          changesetId: cs.id,
          type: 'GATE_REACHED',
          actor: { kind: 'system' },
          payload: {
            reason: 'risk_score_high',
            score: breakdown.score,
            threshold: riskConfig.autoMergeThreshold,
          },
        });
        logger.info(
          { changesetId: cs.id, score: breakdown.score, threshold: riskConfig.autoMergeThreshold },
          'risk-score: above threshold; suppressing auto-promote, surfaced to inbox',
        );
      }

      // Auto-promote check (#154): if the project has rules and the diff
      // matches one, flip the changeset straight to 'promoted' without
      // sitting in the manual approval gate. Errors here are non-fatal —
      // a failure leaves the changeset as 'pr_open' for the human gate.
      // Skipped when the risk-score gate has surfaced this changeset, and
      // always when it changes Mergecrew's own repo config (mergecrew.yaml):
      // that waits for a human whatever the score.
      if (needsApproval || unfinished) continue;
      if (stats.some((s) => matchPathRule(s.path, { categories: NO_AUTO_PROMOTE_CATEGORIES }))) {
        logger.info(
          { changesetId: cs.id },
          'auto-promote: changeset changes mergecrew repo config; leaving it on the manual gate',
        );
        continue;
      }
      try {
        await applyAutoPromoteIfMatches({
          organizationId,
          projectId,
          runId,
          workflowRunId,
          changesetId: cs.id,
          prNumber: pr.number,
          repoRef,
          vcs,
          eventlog,
          logger,
        });
      } catch (e: any) {
        logger.warn(
          { changesetId: cs.id, err: e?.message ?? e },
          'auto-promote: evaluation failed; leaving changeset on the manual gate',
        );
      }
    } catch (e: any) {
      logger.warn(
        { changesetId: cs.id, err: e?.message ?? e },
        'auto-open-pr: failed; leaving changeset as-is',
      );
    }
  }
}

async function applyAutoPromoteIfMatches(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  changesetId: string;
  prNumber: number;
  repoRef: { installationId: string; repoId?: string; repoFullName: string; defaultBranch: string };
  vcs: VcsProvider;
  eventlog: Eventlog;
  logger: Logger;
}): Promise<void> {
  const project = await withTenant(opts.organizationId, (tx) =>
    tx.project.findUnique({ where: { id: opts.projectId } }),
  );
  const rawRules = ((project as any)?.autoPromoteRules ?? []) as unknown[];
  if (rawRules.length === 0) return;

  // Validate cached rules; tolerate (skip) any that lost shape compatibility
  // with the current schema. The UI rejects malformed rules on write, so a
  // bad row here is a migration artifact — log and move on.
  const rules: AutoPromoteRuleType[] = [];
  for (const raw of rawRules) {
    const r = AutoPromoteRule.safeParse(raw);
    if (r.success) rules.push(r.data);
    else opts.logger.warn({ projectId: opts.projectId, raw }, 'auto-promote: skipping invalid rule');
  }
  if (rules.length === 0) return;

  const files = await opts.vcs.getPullRequestFiles(opts.repoRef, opts.prNumber);
  const candidate = {
    files: files.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
  };

  // Parse package.json version diffs lazily — only when at least one rule
  // requires them and at least one package.json is in the diff. We accept
  // the parse result only if EVERY changed package.json yields a clean
  // parse; any single failure leaves `packageJsonChanges` undefined and
  // the matcher's safety rule (#154) rejects requirePackageJsonPatchOnly.
  const needsPkgDiff = rules.some((r) => r.requirePackageJsonPatchOnly);
  const packageFiles = files.filter((f) => /(^|\/)package\.json$/.test(f.path));
  let packageJsonChanges: PackageJsonVersionChange[] | undefined;
  if (needsPkgDiff && packageFiles.length > 0) {
    try {
      const accumulated: PackageJsonVersionChange[] = [];
      let parseFailed = false;
      for (const f of packageFiles) {
        const [before, after] = await Promise.all([
          opts.vcs.getFileAt(opts.repoRef, opts.repoRef.defaultBranch, f.path),
          opts.vcs.getFileAt(opts.repoRef, `refs/pull/${opts.prNumber}/head`, f.path),
        ]);
        const parsed = parsePackageJsonDiff(
          Buffer.from(before.contentBase64, 'base64').toString('utf8'),
          Buffer.from(after.contentBase64, 'base64').toString('utf8'),
        );
        if (parsed === null) {
          parseFailed = true;
          break;
        }
        accumulated.push(...parsed);
      }
      if (!parseFailed) packageJsonChanges = accumulated;
    } catch (err: any) {
      opts.logger.warn(
        { changesetId: opts.changesetId, err: err?.message ?? err },
        'auto-promote: package.json fetch/parse failed; falling back to safe reject',
      );
    }
  }
  const fullCandidate = packageJsonChanges !== undefined
    ? { ...candidate, packageJsonChanges }
    : candidate;

  for (const rule of rules) {
    const result = autoPromoteMatches(rule, fullCandidate);
    if (!result.matched) continue;

    await withTenant(opts.organizationId, (tx) =>
      tx.changeset.update({
        where: { id: opts.changesetId },
        data: { status: 'promoted', updatedAt: new Date() },
      }),
    );
    await opts.eventlog.emit({
      organizationId: opts.organizationId,
      projectId: opts.projectId,
      dailyRunId: opts.runId,
      workflowRunId: opts.workflowRunId,
      changesetId: opts.changesetId,
      type: 'CHANGESET_AUTO_PROMOTED',
      actor: { kind: 'system' },
      payload: { ruleName: rule.name, prNumber: opts.prNumber },
    });
    opts.logger.info(
      { changesetId: opts.changesetId, rule: rule.name },
      'auto-promote: matched, changeset promoted',
    );
    return;
  }
}

/**
 * Trigger the configured dev DeployTarget for each changeset whose PR is
 * open and doesn't yet have a Deploy row. Persists Deploy + sets
 * `Changeset.devDeployId` and status `dev_deployed` (optimistic — we
 * record the trigger), then follows the deploys for up to
 * `MERGECREW_DEV_DEPLOY_WAIT_MS` (default 10 min) and records each
 * Deploy row's final status and URL.
 */
async function triggerPendingDevDeploys(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  deploy: DeployProvider;
  deployTarget: { id: string; kind: string; adapterId: string; config: unknown };
  eventlog: Eventlog;
  logger: Logger;
  /** Host workspace, for the sensitive-path diff gate. */
  workspacePath: string;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, deploy, deployTarget, eventlog, logger, workspacePath } = opts;

  const connected = await withTenant(organizationId, (tx) =>
    tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
  );
  if (!connected) return;
  const baseBranch = effectiveBaseBranch(connected);

  const changesets = await withTenant(organizationId, (tx) =>
    tx.changeset.findMany({
      where: {
        dailyRunId: runId,
        prNumber: { not: null },
        devDeployId: null,
        status: { in: ['pr_open', 'tests_failed'] },
      },
    }),
  );
  if (changesets.length === 0) return;

  const targetRef = {
    id: deployTarget.id,
    kind: deployTarget.kind as 'dev' | 'staging' | 'prod',
    adapterId: deployTarget.adapterId,
    config: (deployTarget.config ?? {}) as Record<string, unknown>,
  };

  const triggered: Array<{
    deployId: string;
    changesetId: string;
    handle: DeployHandle;
    url: string | null;
  }> = [];
  for (const cs of changesets) {
    const correlationId = `${cs.id}-${Date.now()}`;
    try {
      // Auto-dispatch only from a runner-owned branch whose diff does
      // not touch CI / deploy workflows, Dockerfiles or IaC: otherwise
      // the dispatched workflow would run agent-written pipeline code
      // with the tenant's deploy secrets. Such changesets wait for a
      // human. Fails closed when the diff can't be computed.
      const gate = await checkDeployAllowed({ workspacePath, branch: cs.branch, baseBranch });
      if (!gate.ok) {
        await eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          changesetId: cs.id,
          type: 'CHANGESET_FLAGGED',
          actor: { kind: 'system' },
          payload: { reason: 'deploy_blocked', gate: gate.reason, paths: gate.paths ?? [] },
        });
        logger.warn(
          { changesetId: cs.id, gate: gate.reason, paths: gate.paths },
          'auto-deploy-dev: blocked by deploy gate; leaving changeset for a human',
        );
        continue;
      }
      // The commit being deployed, for `${ref.sha}` / `${sha}`. Falls back
      // to the branch name (the old behavior) if the ref can't be read.
      const sha = await branchHeadSha(workspacePath, cs.branch);
      if (!sha) {
        logger.warn(
          { changesetId: cs.id },
          'auto-deploy-dev: head commit of the branch not found; using the branch name as the ref',
        );
      }
      const handle = await deploy.triggerDeploy(targetRef, {
        ref: sha ?? cs.branch,
        branch: cs.branch,
        correlationId,
      });
      const url = await deploy
        .resolveUrlForRef(targetRef, cs.branch, { branch: cs.branch, sha: sha ?? undefined })
        .catch(() => null);

      const dep = await withTenant(organizationId, (tx) =>
        tx.deploy.create({
          data: {
            organizationId,
            projectId,
            changesetId: cs.id,
            deployTargetId: deployTarget.id,
            ref: cs.branch,
            correlationId,
            externalRunId: handle.externalRunId,
            url: url ?? null,
            status: 'queued',
            startedAt: new Date(),
          },
        }),
      );

      await withTenant(organizationId, (tx) =>
        tx.changeset.update({
          where: { id: cs.id },
          data: {
            devDeployId: dep.id,
            status: cs.status === 'tests_failed' ? cs.status : 'dev_deployed',
            updatedAt: new Date(),
          },
        }),
      );

      await eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        changesetId: cs.id,
        type: 'CHANGESET_DEV_DEPLOYED',
        actor: { kind: 'system' },
        payload: { deployId: dep.id, externalRunId: handle.externalRunId, url, correlationId },
      });
      triggered.push({ deployId: dep.id, changesetId: cs.id, handle, url: url ?? null });
    } catch (e: any) {
      logger.warn(
        { changesetId: cs.id, err: e?.message ?? e },
        'auto-deploy-dev: failed; leaving changeset as-is',
      );
    }
  }

  // Follow the triggered deploys (together, up to one shared wait) so
  // each Deploy row ends with the provider's status and URL instead of
  // staying `queued`. Rows still running when the wait ends keep their
  // last status.
  const timeoutMs = devDeployWaitMs();
  await Promise.all(
    triggered.map(async (t) => {
      try {
        const status = await followDeploy(deploy, t.handle, {
          timeoutMs,
          onError: (err) =>
            logger.warn(
              { changesetId: t.changesetId, err: (err as Error)?.message ?? err },
              'auto-deploy-dev: status check failed',
            ),
        });
        const update = deployRowUpdate(status, t.url);
        await withTenant(organizationId, (tx) =>
          tx.deploy.update({ where: { id: t.deployId }, data: update }),
        );
        logger.info(
          {
            changesetId: t.changesetId,
            deployId: t.deployId,
            status: update.status,
            url: update.url,
          },
          'auto-deploy-dev: deploy status recorded',
        );
      } catch (e: any) {
        logger.warn(
          { changesetId: t.changesetId, deployId: t.deployId, err: e?.message ?? e },
          'auto-deploy-dev: could not record the deploy status',
        );
      }
    }),
  );
}

const BUILD_TEST_SKILLS = new Set([
  'build.run_typecheck',
  'build.run_lint',
  'build.run_unit_tests',
  'build.run_integration_tests',
]);

/**
 * Update the active Changeset's testSummary after a build/test skill runs.
 * Status transitions:
 *   - on entry from `proposed`: → `building` (a build has started)
 *   - if skill failed or output indicates failures: → `tests_failed`
 *   - if skill succeeded: → `testing` (PR-open will advance to pr_open)
 * The "active" changeset is the most recent non-terminal one for this run.
 */
async function recordBuildResult(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  skillName: string;
  output: { stdout?: string; stderr?: string; exitCode?: number } | null;
  isError: boolean;
  eventlog: Eventlog;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, skillName, output, isError, eventlog } = opts;
  const cs = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({
      where: {
        dailyRunId: runId,
        status: { in: ['proposed', 'building', 'testing', 'tests_failed'] },
      },
      orderBy: { updatedAt: 'desc' },
    }),
  );
  if (!cs) return; // no active changeset yet (build ran before any commit)

  const counts = parseTestOutput(skillName, output?.stdout ?? '', output?.stderr ?? '');
  const failed = buildCallFailed(skillName, output, isError, counts);
  const merged = mergeIntoSummary(cs.testSummary as TestSummary | null, skillName, counts);

  const nextStatus = failed ? 'tests_failed' : cs.status === 'tests_failed' ? cs.status : 'testing';

  await withTenant(organizationId, (tx) =>
    tx.changeset.update({
      where: { id: cs.id },
      data: { testSummary: merged as any, status: nextStatus, updatedAt: new Date() },
    }),
  );

  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    changesetId: cs.id,
    type: failed ? 'CHANGESET_TESTS_FAILED' : 'CHANGESET_TESTS_PASSED',
    actor: { kind: 'system' },
    payload: { skillName, counts },
  });
}

/** A build / test tool call failed: an error, a non-zero exit, or failed tests in its output. */
function buildCallFailed(
  skillName: string,
  output: { stdout?: string; stderr?: string; exitCode?: number } | null,
  isError: boolean,
  counts = parseTestOutput(skillName, output?.stdout ?? '', output?.stderr ?? ''),
): boolean {
  return isError || (output?.exitCode !== undefined && output.exitCode !== 0) || counts.failed > 0;
}

/**
 * After a branch update's Coder step: push the updated branch when the
 * gate allows it (pushBranchUpdate), keep the changeset's risk score
 * current, record the result on the step and, when pushed, emit
 * BRANCH_UPDATE_PUSHED on the run and the changeset.
 */
async function finishBranchUpdateCoder(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  request: BranchUpdateRequest;
  coderOutput: unknown;
  checks: BranchUpdateCheck[];
  conflicted: string[];
  vcs: VcsProvider | undefined;
  repo: {
    installationId: string;
    repoId: string | null;
    repoFullName: string;
    defaultBranch: string;
  } | null;
  workspacePath: string;
  eventlog: Eventlog;
  logger: Logger;
  writeOutput: (output: unknown) => Promise<unknown>;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, stepId, request, vcs, repo, logger } =
    opts;
  if (!vcs || !repo) {
    await opts.writeOutput({
      branchUpdate: {
        pushed: false,
        reason: 'prepare_failed',
        previousHeadSha: request.previousHeadSha,
      },
    });
    return;
  }
  const repoRef = {
    installationId: repo.installationId,
    repoId: repo.repoId ?? undefined,
    repoFullName: repo.repoFullName,
    defaultBranch: repo.defaultBranch,
  };
  const limits = await loadBlastRadiusLimits(organizationId, projectId);
  const result = await pushBranchUpdate({
    workspacePath: opts.workspacePath,
    request,
    coderOutput: opts.coderOutput,
    checks: opts.checks,
    conflicted: opts.conflicted,
    vcs,
    repo: repoRef,
    protectedBranches: [request.baseBranch, repo.defaultBranch],
    limits,
    stats: (branch, base) => getLocalBranchStats(opts.workspacePath, branch, base),
    scan: async (branch, base) => {
      const cs = await withTenant(organizationId, (tx) =>
        tx.changeset.findFirst({ where: { id: request.changesetId }, select: { title: true } }),
      );
      return scanChangesetBeforePush({
        workspacePath: opts.workspacePath,
        branch,
        baseBranch: base,
        title: cs?.title ?? '',
        body: '',
      });
    },
    logger,
  });
  const { stats, ...recorded } = result;
  await opts.writeOutput({
    branchUpdate: {
      ...recorded,
      ...(recorded.text ? { text: recorded.text.slice(0, 8_000) } : {}),
    },
  });
  logger.info(
    { stepId, changesetId: request.changesetId, pushed: result.pushed, reason: result.reason },
    result.pushed ? 'branch update: pushed' : 'branch update: not pushed',
  );
  if (!result.pushed) return;
  if (stats) {
    // The PR's diff against the new base: keep the risk score current.
    const riskConfig = await loadRiskScoreConfig(organizationId, projectId);
    const risk = computeRiskScore({ files: stats }, riskConfig.sensitivePaths);
    await withTenant(organizationId, (tx) =>
      tx.changeset.update({
        where: { id: request.changesetId },
        data: {
          riskScore: risk.score,
          riskScoreBreakdown: {
            filesChanged: risk.filesChanged,
            linesChanged: risk.linesChanged,
            sensitiveHits: risk.sensitiveHits,
          } as any,
          updatedAt: new Date(),
        },
      }),
    ).catch((err: unknown) =>
      logger.warn(
        { err: (err as Error)?.message ?? err },
        'branch update: could not update the risk score',
      ),
    );
  }
  await opts.eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: stepId,
    changesetId: request.changesetId,
    type: 'BRANCH_UPDATE_PUSHED',
    actor: { kind: 'system' },
    payload: {
      prNumber: request.prNumber,
      prUrl: request.prUrl ?? null,
      previousHeadSha: request.previousHeadSha,
      headSha: result.headSha ?? null,
      conflicted: result.conflicted ?? [],
    },
  });
}

/**
 * Input for a step of a branch update run: the Coder gets the fixed
 * update instruction (the files that conflict, the pull request it's
 * for, the reviewer's feedback on a loop-back round); a reviewer gets
 * only what the update changed since the approved head.
 */
async function synthesizeBranchUpdateInput(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  agentRef: string;
  agentKind: string;
  request: BranchUpdateRequest;
  conflicted: string[];
  workspacePath: string;
}): Promise<unknown> {
  const { organizationId, projectId, runId, agentRef, request } = opts;
  const cs = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({
      where: { id: request.changesetId, projectId },
      select: { id: true, title: true, whyParagraph: true, branch: true },
    }),
  );
  // The conflicted files as the first Coder round recorded them (the
  // merge is concluded by then, so the workspace no longer shows them).
  const coderSteps = await withTenant(organizationId, (tx) =>
    tx.agentStep.findMany({
      where: { workflowRun: { dailyRunId: runId }, agentKind: CODER_AGENT_KIND, status: STEP_DONE },
      orderBy: { finishedAt: 'asc' },
      select: { output: true },
    }),
  );
  const recorded = coderSteps
    .map((s) => branchUpdateResultOf(s.output)?.conflicted ?? [])
    .find((c) => c.length > 0);
  const conflicted = opts.conflicted.length > 0 ? opts.conflicted : (recorded ?? []);
  if (opts.agentKind === REVIEWER_AGENT_KIND) {
    return branchUpdateReviewerInput({
      runId,
      agentRef,
      request,
      changeset: {
        id: request.changesetId,
        title: cs?.title ?? `Pull request #${request.prNumber}`,
        branch: cs?.branch ?? request.branch,
      },
      conflicted,
      updateDiff: await branchUpdateDiffFor(opts.workspacePath, request),
    });
  }
  const reviewerStep = await withTenant(organizationId, (tx) =>
    tx.agentStep.findFirst({
      where: {
        workflowRun: { dailyRunId: runId },
        agentKind: REVIEWER_AGENT_KIND,
        status: STEP_DONE,
      },
      orderBy: { finishedAt: 'desc' },
      select: { output: true },
    }),
  );
  const review = reviewerStep?.output as {
    verdict?: string;
    reasoning?: string;
    requestedChanges?: string[];
  } | null;
  const task = await runPickedUpTask(organizationId, projectId, request.sourceRunId).catch(
    () => null,
  );
  return branchUpdateCoderInput({
    runId,
    agentRef,
    request,
    changeset: cs,
    conflicted,
    task: task ? { id: task.id, body: task.body } : null,
    reviewerFeedback:
      review?.verdict === 'request_changes'
        ? { reasoning: review.reasoning ?? '', requestedChanges: review.requestedChanges ?? [] }
        : null,
  });
}

function splitCommitMessage(msg: string): { title: string; whyParagraph: string } {
  const trimmed = msg.trim();
  if (!trimmed) return { title: '', whyParagraph: '' };
  const blank = trimmed.indexOf('\n\n');
  if (blank < 0) return { title: trimmed, whyParagraph: '' };
  return {
    title: trimmed.slice(0, blank).trim(),
    whyParagraph: trimmed.slice(blank + 2).trim(),
  };
}

/**
 * Read the project's blast-radius limits (#285). Falls back to safe
 * defaults if the row is missing the columns somehow (back-compat for
 * environments lagging on migrations).
 */
async function loadBlastRadiusLimits(
  organizationId: string,
  projectId: string,
): Promise<BlastRadiusLimits> {
  const row = await withTenant(organizationId, (tx) =>
    tx.project.findUnique({
      where: { id: projectId },
      select: { maxFilesChanged: true, maxLinesChanged: true, deniedPaths: true },
    }),
  );
  return {
    maxFilesChanged: row?.maxFilesChanged ?? 25,
    maxLinesChanged: row?.maxLinesChanged ?? 1000,
    deniedPaths: Array.isArray(row?.deniedPaths)
      ? (row.deniedPaths as string[])
      : [...DEFAULT_DENIED_PATHS],
  };
}

/**
 * Read the project's risk-score config (#286). Same back-compat posture
 * as loadBlastRadiusLimits — defaults match the migration's defaults so
 * old rows behave the same as new ones once they're filled in.
 */
async function loadRiskScoreConfig(
  organizationId: string,
  projectId: string,
): Promise<{ autoMergeThreshold: number; sensitivePaths: string[] }> {
  const row = await withTenant(organizationId, (tx) =>
    tx.project.findUnique({
      where: { id: projectId },
      select: { autoMergeThreshold: true, sensitivePaths: true },
    }),
  );
  return {
    autoMergeThreshold: row?.autoMergeThreshold ?? 50,
    sensitivePaths: Array.isArray(row?.sensitivePaths)
      ? (row.sensitivePaths as string[])
      : [...DEFAULT_RISK_SENSITIVE_PATHS],
  };
}

async function checkDailyBudget(
  organizationId: string,
): Promise<{ exceeded: boolean; spent: number; budget: number | null }> {
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const org = await withTenant(organizationId, (tx) =>
    tx.organization.findUnique({ where: { id: organizationId } }),
  );
  const budget =
    org?.dailyBudgetUsd === null || org?.dailyBudgetUsd === undefined
      ? null
      : Number(org.dailyBudgetUsd);
  if (budget === null) return { exceeded: false, spent: 0, budget: null };
  const agg = await withTenant(organizationId, (tx) =>
    tx.llmInvocation.aggregate({
      where: { organizationId, occurredAt: { gte: since } },
      _sum: { usdEstimate: true },
    }),
  );
  const spent = Number(agg._sum.usdEstimate ?? 0);
  return { exceeded: spent >= budget, spent, budget };
}

async function nextSequence(kind: 'model' | 'tool', stepId: string): Promise<number> {
  // Naive: count existing rows. With high contention switch to an advisory-locked counter.
  const c = await (await import('@mergecrew/db')).withSystem(async (tx) => {
    if (kind === 'model') return tx.modelTurn.count({ where: { agentStepId: stepId } });
    return tx.toolCall.count({ where: { agentStepId: stepId } });
  });
  return c + 1;
}

/** An agent ref's kind, resolved the way the step resolves its definition. */
function agentKindFor(cfg: MergecrewConfig, ref: string): string | undefined {
  return (resolveAgentByRef(cfg.agents, ref) ?? defaultConfig().agents[ref])?.kind;
}

async function synthesizeAgentInput(
  organizationId: string,
  projectId: string,
  runId: string,
  agentRef: string,
  agentDef: { kind: string },
  cfg: MergecrewConfig,
  /** Called after this step claims a queued task (Planner / PM, or a no-plan Coder). */
  onClaimed?: (intent: ClaimedIntent) => Promise<unknown>,
  opts: { hasRunInstruction?: boolean } = {},
): Promise<unknown> {
  // A run on a workflow without a Planner (picked by a budget profile):
  // the Coder takes the task and plans it itself.
  const skipsPlanning = async (): Promise<boolean> => {
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } }),
    );
    return runSkipsPlanning(cfg, run?.metadata, (ref) => agentKindFor(cfg, ref));
  };

  // Backlog mode (see backlog-mode.ts): asked only after the step found
  // no task to claim.
  const backlogInput = () =>
    loadBacklogModeInput({
      organizationId,
      projectId,
      runId,
      agentRef,
      hasRunInstruction: opts.hasRunInstruction === true,
    });
  // Discovery mode for the planner (#492). When a project has no
  // queued intent AND no prior changesets, there is no concrete task
  // to plan against — the default planner prompt would degenerate to
  // "please give me instructions." Instead we set a `mode: 'discovery'`
  // flag and the runner (caller below) swaps in
  // PLANNER_DISCOVERY_SYSTEM_PROMPT so the planner explores the repo
  // and proposes three candidate first runs. The orchestrator routes
  // on `output.mode === 'discovery'` to terminate the chain.
  if (agentDef.kind === PLANNER_AGENT_KIND) {
    const [queuedIntents, priorChangesets] = await Promise.all([
      withTenant(organizationId, (tx) =>
        tx.intentInboxItem.count({ where: { projectId, status: 'queued' } }),
      ),
      withTenant(organizationId, (tx) => tx.changeset.count({ where: { projectId } })),
    ]);
    if (queuedIntents === 0 && priorChangesets === 0) {
      // A task saved on the run at start but cancelled since isn't what
      // this run works on.
      await releaseUnclaimedRunTask(organizationId, runId);
      return {
        runId,
        agentRef,
        mode: 'discovery',
        instruction:
          'No task has been queued yet for this project. Explore the repo and propose three candidate first runs.',
      };
    }
  }

  // Reviewer agents (#334) consume the planner's plan AND the coder's
  // changeset to produce a structured verdict. If the runner already
  // detected an out-of-scope edit (#333 emit), include that signal in
  // the input so the LLM doesn't have to re-derive it — the prompt is
  // primed toward request_changes when it's there.
  if (agentDef.kind === REVIEWER_AGENT_KIND) {
    const planStep = await withTenant(organizationId, (tx) =>
      tx.agentStep.findFirst({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: PLANNER_AGENT_KIND,
          status: STEP_DONE,
          output: { not: undefined },
        },
        orderBy: { finishedAt: 'desc' },
        select: { output: true },
      }),
    );
    const planMarkdown =
      (planStep?.output as { planMarkdown?: string } | null)?.planMarkdown ?? null;
    // No plan in a no-plan run: review against the task instead.
    const noPlanTask =
      !planMarkdown && (await skipsPlanning())
        ? await runPickedUpTask(organizationId, projectId, runId)
        : null;

    // Most recent changeset produced in this run. The reviewer fetches
    // the actual diff via its read-only repo skills (the changeset row
    // doesn't store the diff text — it lives in git). We hand over
    // the changeset id, title, and the file paths from the risk-score
    // breakdown so the reviewer has structured context to start from.
    const cs = await withTenant(organizationId, (tx) =>
      tx.changeset.findFirst({
        where: { projectId, dailyRunId: runId },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, title: true, branch: true, riskScoreBreakdown: true },
      }),
    );

    // Hint signal from #333. The reviewer can fast-path to
    // request_changes when this is non-empty.
    const outOfScopeEvents = await withTenant(organizationId, (tx) =>
      tx.timelineEvent.findMany({
        where: {
          projectId,
          dailyRunId: runId,
          type: 'AGENT_DECISION',
        },
        orderBy: { occurredAt: 'desc' },
        take: 5,
        select: { payload: true },
      }),
    );
    const outOfScopeHits = outOfScopeEvents
      .map((e) => e.payload as { kind?: string; offending?: unknown } | null)
      .filter((p): p is { kind: string; offending: unknown } => p?.kind === 'out_of_scope_edit');

    return {
      runId,
      agentRef,
      // Specialist reviewers (a Reviewer-kind agent under another ref)
      // review for what their own system prompt covers.
      instruction:
        (agentRef === 'reviewer'
          ? `You are the Reviewer agent. Decide whether the diff is ready for PR open.`
          : `You are the ${agentRef} reviewer. Review the diff for what your instructions cover and give your verdict.`) +
        (noPlanTask
          ? ' There is no separate plan for this run: review the diff against the task (`task`).'
          : ''),
      planMarkdown,
      ...(noPlanTask ? { task: { id: noPlanTask.id, body: noPlanTask.body } } : {}),
      changeset: cs
        ? {
            id: cs.id,
            title: cs.title,
            branch: cs.branch,
            filesChanged:
              (cs.riskScoreBreakdown as { paths?: string[] } | null)?.paths ?? [],
          }
        : null,
      outOfScopeHints: outOfScopeHits.map((h) => h.offending),
    };
  }

  // Coder agents (#333) consume the planner's markdown plan from the
  // most recent planner step in this run. We use the persisted
  // agent_steps.output rather than scanning timeline events — the
  // output is the canonical store; the event is just a notification.
  if (agentDef.kind === CODER_AGENT_KIND) {
    const planStep = await withTenant(organizationId, (tx) =>
      tx.agentStep.findFirst({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: PLANNER_AGENT_KIND,
          status: STEP_DONE,
          output: { not: undefined },
        },
        orderBy: { finishedAt: 'desc' },
        select: { output: true },
      }),
    );
    const planMarkdown =
      (planStep?.output as { planMarkdown?: string } | null)?.planMarkdown ?? null;
    // Loop-back path (#349): if the latest reviewer step in this run
    // requested changes, surface its reasoning + requestedChanges so
    // the coder addresses them directly instead of re-running blind.
    // First coder pass returns null here (no prior reviewer step).
    const reviewerStep = await withTenant(organizationId, (tx) =>
      tx.agentStep.findFirst({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: REVIEWER_AGENT_KIND,
          status: STEP_DONE,
          output: { not: undefined },
        },
        orderBy: { finishedAt: 'desc' },
        select: { output: true },
      }),
    );
    const reviewerOutput = reviewerStep?.output as
      | { verdict?: string; reasoning?: string; requestedChanges?: string[] }
      | null;
    const carefulReviewerFeedback =
      reviewerOutput && reviewerOutput.verdict === 'request_changes'
        ? {
            reasoning: reviewerOutput.reasoning ?? '',
            requestedChanges: reviewerOutput.requestedChanges ?? [],
          }
        : null;
    if (!planMarkdown && (await skipsPlanning())) {
      // The task stands in for the plan; the first round claims it.
      const task = await takeRunTask(organizationId, projectId, runId, onClaimed);
      return noPlanCoderInput({ runId, agentRef, task, carefulReviewerFeedback });
    }
    // The task the run took, next to the plan: a plan summarises it, and
    // data the task carries (tables, numbers, links) must not get lost
    // between the Planner and the Coder.
    const task = await runPickedUpTask(organizationId, projectId, runId);
    return {
      runId,
      agentRef,
      instruction: task
        ? `You are the ${agentRef} coder. Implement the plan below using your tools. The task the plan was made from is in \`task\`: use the data it gives (tables, numbers, links) where the plan refers to it.`
        : `You are the ${agentRef} coder. Implement the plan below using your tools.`,
      planMarkdown,
      ...(task ? { task: { id: task.id, body: task.body } } : {}),
      ...(carefulReviewerFeedback ? { carefulReviewerFeedback } : {}),
    };
  }

  // Pull recent intent inbox + recent issues + last digest to seed the Discovery agent.
  if (agentRef === 'discovery') {
    const intents = await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findMany({
        where: { projectId, status: 'queued' },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    );
    return {
      runId,
      intents: intents.map((i) => ({ id: i.id, body: i.body, submittedAt: i.createdAt.toISOString() })),
    };
  }
  if (agentRef === 'pm') {
    return { runId, instruction: 'Translate discovery output into 1–3 prioritized intents with one-paragraph specs.' };
  }

  // BackendEngineer (#518) / FrontendEngineer (#519), V2.af roster.
  // Both consume the most recent PM spec in this run and implement
  // their half of it. PM tags the spec `target: backend | frontend |
  // both`; the engineer whose target doesn't match short-circuits
  // with `skip: true` so the agent emits a one-line `SKIPPED:` and
  // exits without making changes — fan-in still resolves cleanly
  // because the step `completes`. The agents run without a spec only
  // on a misconfigured graph (no PM stage upstream); we surface that
  // as a skip too rather than letting the LLM invent work.
  if (
    agentDef.kind === BACKEND_ENGINEER_AGENT_KIND ||
    agentDef.kind === FRONTEND_ENGINEER_AGENT_KIND
  ) {
    const isBackend = agentDef.kind === BACKEND_ENGINEER_AGENT_KIND;
    const myTarget: PmSpecTarget = isBackend ? 'backend' : 'frontend';
    const otherTarget: PmSpecTarget = isBackend ? 'frontend' : 'backend';
    const role = isBackend ? 'Backend Engineer' : 'Frontend Engineer';
    const portion = isBackend ? 'server-side' : 'UI';
    const sibling = isBackend ? 'Frontend Engineer' : 'Backend Engineer';
    const siblingScope = isBackend ? 'UI changes' : 'server code';

    const spec = await loadPmSpecForRun(organizationId, runId);
    if (!spec) {
      return {
        runId,
        agentRef,
        instruction:
          'No PM spec is available for this run. Emit a single line `SKIPPED: no_pm_spec` and stop.',
        skip: true,
        skipReason: 'no_pm_spec',
      };
    }
    if (spec.target === otherTarget) {
      return {
        runId,
        agentRef,
        instruction: `PM tagged this spec \`target: ${otherTarget}\` — there is no ${myTarget} work in scope. Emit a single line \`SKIPPED: target_mismatch\` and stop.`,
        skip: true,
        skipReason: 'target_mismatch',
        spec,
      };
    }
    return {
      runId,
      agentRef,
      instruction: `You are the ${role}. Implement the ${portion} portion of the supplied spec. The ${sibling} is running in parallel — leave ${siblingScope} to them.`,
      spec,
    };
  }

  // DocWriter agent input (#525, V2.af roster). Final roster agent
  // — runs in the parallel observation stage alongside Observation /
  // DesignReviewer / BugTriage. Input bundles the run's most-recent
  // changeset (id, branch, title, PR number) so the agent can write
  // a docs-follow-up commit with a subject like `docs: follow-up to
  // PR #<n>`.
  if (agentDef.kind === DOC_WRITER_AGENT_KIND) {
    const cs = await withTenant(organizationId, (tx) =>
      tx.changeset.findFirst({
        where: { projectId, dailyRunId: runId },
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          title: true,
          branch: true,
          whyParagraph: true,
          prNumber: true,
          prUrl: true,
        },
      }),
    );
    return {
      runId,
      agentRef,
      instruction:
        'You are the Doc Writer. Decide whether the supplied changeset warrants a docs update. Only edit README.md / docs/** / CHANGELOG.md — never source files. Commit on a sibling branch with a subject like `docs: follow-up to PR #<n>`. Emit the structured VERDICT block prescribed by your system prompt; choose `no_op` when no user-facing change in the run warrants a doc update.',
      changeset: cs,
    };
  }

  // Observation agent input (#523, V2.af roster). Runs in the
  // parallel observation stage alongside DesignReviewer / BugTriage
  // / DocWriter. Distinct from DesignReviewer: Observation does an
  // HTTP-level smoke check (does the page respond, 2xx, expected
  // keywords) — DesignReviewer does the visual-level check. Pulls
  // the dev URL from the SRE step's `output.deployment.url` so the
  // agent doesn't have to re-resolve.
  if (agentDef.kind === OBSERVATION_AGENT_KIND) {
    const sreStep = await withTenant(organizationId, (tx) =>
      tx.agentStep.findFirst({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: SRE_AGENT_KIND,
          status: STEP_DONE,
          output: { not: undefined },
        },
        orderBy: { finishedAt: 'desc' },
        select: { output: true },
      }),
    );
    const devUrl =
      (sreStep?.output as { deployment?: { url?: string | null } } | null)
        ?.deployment?.url ?? null;
    return {
      runId,
      agentRef,
      instruction:
        'You are the Observation agent. Run web.smoke_check against the supplied dev URL, assert HTTP 2xx, and emit the structured VERDICT block prescribed by your system prompt. When the dev URL is null, emit the no-deploy fallback verdict. If the smoke check fails and you have tracker.create_issue, file an issue describing the failure before terminating.',
      devUrl,
    };
  }

  // DesignReviewer agent input (#522, V2.af roster). Runs in the
  // parallel observation stage after SRE. Pulls the dev URL from the
  // most-recent SRE step's `output.deployment.url` so the agent
  // doesn't have to re-resolve via `deploy.url_for_branch` for the
  // happy path. Falls back to null so the agent's no-vision /
  // no-deploy branch (system prompt prescribes a fallback verdict)
  // still parses cleanly.
  if (agentDef.kind === DESIGN_REVIEWER_AGENT_KIND) {
    const sreStep = await withTenant(organizationId, (tx) =>
      tx.agentStep.findFirst({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: SRE_AGENT_KIND,
          status: STEP_DONE,
          output: { not: undefined },
        },
        orderBy: { finishedAt: 'desc' },
        select: { output: true },
      }),
    );
    const devUrl =
      (sreStep?.output as { deployment?: { url?: string | null } } | null)
        ?.deployment?.url ?? null;
    const cs = await withTenant(organizationId, (tx) =>
      tx.changeset.findFirst({
        where: { projectId, dailyRunId: runId },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, branch: true, title: true },
      }),
    );
    return {
      runId,
      agentRef,
      instruction:
        'You are the Design Reviewer agent. Capture a screenshot of the supplied dev URL via web.screenshot_url, pass it to design.review_screenshot for visual diff, and emit the structured VERDICT block prescribed by your system prompt. When the dev URL is null or no vision-capable model is configured, emit the no-vision fallback verdict.',
      devUrl,
      changeset: cs,
    };
  }

  // SRE agent input (#521, V2.af roster). SRE moves the QA-passed
  // changeset to the dev environment via the existing DeployProvider
  // adapter (the dev-deploy code lives in `triggerPendingDevDeploys`
  // below — kept as the implementation the SRE post-process calls).
  // Input bundles the in-flight changeset (id, PR number, branch) +
  // the project's configured dev deploy target so the agent can
  // reference adapter/URL without re-querying.
  if (agentDef.kind === SRE_AGENT_KIND) {
    const cs = await withTenant(organizationId, (tx) =>
      tx.changeset.findFirst({
        where: {
          projectId,
          dailyRunId: runId,
          prNumber: { not: null },
          status: { in: ['pr_open', 'testing', 'dev_deployed'] },
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, title: true, branch: true, prNumber: true, prUrl: true, status: true },
      }),
    );
    const dt = await withTenant(organizationId, (tx) =>
      tx.deployTarget.findFirst({
        where: { projectId, kind: 'dev', disabledAt: null },
        select: { id: true, adapterId: true, kind: true },
      }),
    );
    return {
      runId,
      agentRef,
      instruction:
        'You are the SRE agent. Trigger the dev deploy for the supplied changeset via `deploy.dev`, poll `deploy.status` until terminal, then post the dev URL as a PR comment via `repo.git.comment_pr`. On failure, capture `deploy.logs` (last 200 lines) and comment them on the PR so a human can debug. Do not promote to production.',
      changeset: cs,
      deployTarget: dt,
    };
  }

  // QA agent input (#520, V2.af roster). QA reads the in-flight
  // changeset the engineers produced — branch name, the file paths
  // recorded on the risk-score breakdown — and the PM spec the
  // changeset was built against so the agent can compare delivered
  // work against acceptance criteria. The actual test execution
  // happens through the build/test skills (read-only as far as the
  // repo is concerned); this branch just stages the context.
  if (agentDef.kind === QA_AGENT_KIND) {
    const spec = await loadPmSpecForRun(organizationId, runId);
    const cs = await withTenant(organizationId, (tx) =>
      tx.changeset.findFirst({
        where: {
          projectId,
          dailyRunId: runId,
          status: { in: ['proposed', 'building', 'testing', 'tests_failed', 'pr_open'] },
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, title: true, branch: true, riskScoreBreakdown: true },
      }),
    );
    return {
      runId,
      agentRef,
      instruction:
        'You are the QA agent. Verify the engineers\' changeset by running install, typecheck, lint, unit tests, and integration tests in order. Emit the structured VERDICT block prescribed by your system prompt. Do not edit files.',
      changeset: cs
        ? {
            id: cs.id,
            title: cs.title,
            branch: cs.branch,
            filesChanged:
              (cs.riskScoreBreakdown as { paths?: string[] } | null)?.paths ?? [],
          }
        : null,
      spec,
    };
  }

  // PM agent input (#517, V2.af roster). Consumes the oldest queued
  // intent and scopes it into a spec the engineer agents read. Mirrors
  // the planner-seed-goal path (#493) below — the two are mutually
  // exclusive in practice because a project runs ONE graph profile at
  // a time. The intent is flipped `queued → picked_up` atomically so a
  // parallel/retry run doesn't re-consume it.
  if (agentDef.kind === PM_AGENT_KIND) {
    const intent = await claimQueuedIntent(organizationId, projectId, runId);
    if (intent) {
      await onClaimed?.(intent);
      return {
        runId,
        agentRef,
        instruction:
          'You are the PM agent. Scope the supplied intent into a single structured spec the engineers can implement in one run. Use the format the PM_SYSTEM_PROMPT prescribes; respond with SPEC_GAP if the intent is too vague or too large.' +
          contextPathsInstruction(intent.contextPaths),
        intent: {
          id: intent.id,
          body: intent.body,
          submittedByUserId: intent.submittedByUserId,
          sourceKey: intent.sourceKey,
          ...(intent.contextPaths.length > 0 ? { contextPaths: intent.contextPaths } : {}),
        },
      };
    }
    // No queued intent: write the backlog when the project qualifies.
    const backlog = await backlogInput();
    if (backlog) return backlog;
    // The roster graph's discovery edge should have routed to __end__
    // before reaching here, but if it didn't (custom graph, hand-edited
    // dispatch), return a stub input — the PM agent will emit `SPEC_GAP`
    // since there's nothing to scope.
    return {
      runId,
      agentRef,
      instruction:
        'No queued intent. Respond with SPEC_GAP: explain that there is nothing to scope yet.',
    };
  }

  // Planner seed goal (#493). When the onboarding wizard captured a
  // first-task description, it persists as a queued IntentInboxItem.
  // The planner consumes the oldest queued intent on its next run and
  // plans against the goal text instead of asking the LLM "what would
  // you like me to do?". The intent is flipped to `picked_up` with
  // `pickedUpRunId = runId` atomically so a parallel/retry run doesn't
  // re-consume the same goal. Other agentRefs (discovery, pm,
  // engineers) keep their own paths.
  if (agentDef.kind === PLANNER_AGENT_KIND) {
    const intent = await claimQueuedIntent(organizationId, projectId, runId);
    if (intent) {
      await onClaimed?.(intent);
      return {
        runId,
        agentRef,
        instruction:
          'A task was queued for this project (`seedGoal`). Plan against it — produce a structured "Files to touch" plan exactly as the default planner prompt asks.' +
          contextPathsInstruction(intent.contextPaths),
        seedGoal: intent.body,
        seedGoalIntentId: intent.id,
        ...(intent.contextPaths.length > 0 ? { contextPaths: intent.contextPaths } : {}),
      };
    }
    // Nothing to plan against: write the backlog when the project qualifies.
    const backlog = await backlogInput();
    if (backlog) return backlog;
  }

  // Implementing agents on a tests_failed loop or PR review pass should see
  // the open reviewer comments so they can address them directly. Looks at
  // the most-recently-updated active changeset in this run; resolved
  // comments are filtered out so the list shrinks as work progresses.
  const reviewerFeedback = await loadReviewerFeedback(organizationId, projectId, runId, agentRef);
  return {
    runId,
    instruction: `You are the ${agentRef} agent. Plan and execute your scoped task.`,
    ...(reviewerFeedback ? { reviewerFeedback } : {}),
  };
}

/**
 * Load the most recent PM spec persisted in this daily run (#518).
 *
 * The PM agent post-process writes `{ spec, markdown, sourceIntentId }`
 * onto `agent_steps.output` (see PM_AGENT_KIND post-process above).
 * Engineer agents call this helper to retrieve the structured spec —
 * the markdown is kept on the row for UI display but we return only
 * the parsed shape so consumers don't re-parse it.
 *
 * Returns `null` when no completed PM step exists in the run, or when
 * the most recent one parsed to `null` (SPEC_GAP). The caller is
 * expected to treat both cases the same: no engineering work to do.
 */
async function loadPmSpecForRun(
  organizationId: string,
  runId: string,
): Promise<ParsedPmSpec | null> {
  const pmStep = await withTenant(organizationId, (tx) =>
    tx.agentStep.findFirst({
      where: {
        workflowRun: { dailyRunId: runId },
        agentKind: PM_AGENT_KIND,
        status: STEP_DONE,
        output: { not: undefined },
      },
      orderBy: { finishedAt: 'desc' },
      select: { output: true },
    }),
  );
  const persisted = pmStep?.output as
    | { spec?: ParsedPmSpec | null; markdown?: string }
    | null
    | undefined;
  if (!persisted) return null;
  // Prefer the parsed shape — but if the PM step ran before #518
  // shipped, the persisted spec lacks `target`. Re-parse the markdown
  // in that case so callers always get the new field. Re-parse also
  // covers the SPEC_GAP path (spec === null but markdown present).
  if (persisted.spec && (persisted.spec as ParsedPmSpec).target) {
    return persisted.spec;
  }
  if (persisted.markdown) {
    return parsePmSpec(persisted.markdown);
  }
  return null;
}

async function loadReviewerFeedback(
  organizationId: string,
  projectId: string,
  runId: string,
  agentRef: string,
): Promise<{
  changesetId: string;
  instruction: string;
  comments: Array<{
    id: string;
    parentId: string | null;
    filePath: string;
    lineRange: { startLine: number; endLine: number } | null;
    body: string;
    author: string;
    createdAt: string;
  }>;
} | null> {
  // Only the engineer / qa loop benefits from inline reviewer feedback —
  // discovery and PM run before any changeset exists, sre's brief is the
  // deploy not the diff, and downstream observation agents work post-merge.
  const consumers = new Set([
    'backend_engineer',
    'frontend_engineer',
    'qa',
  ]);
  if (!consumers.has(agentRef)) return null;

  const cs = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({
      where: {
        projectId,
        dailyRunId: runId,
        status: { in: ['proposed', 'building', 'testing', 'tests_failed', 'pr_open'] },
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    }),
  );
  if (!cs) return null;

  const rows = await withTenant(organizationId, (tx) =>
    tx.changesetComment.findMany({
      where: { changesetId: cs.id, resolvedAt: null },
      orderBy: { createdAt: 'asc' },
      include: { user: { select: { email: true, name: true } } },
    }),
  );
  if (rows.length === 0) return null;

  return {
    changesetId: cs.id,
    instruction:
      'Reviewer comments below are open on the current changeset. Address each one and call `changeset.resolve_comment` with its id once handled. If a comment is out of scope, leave it open and explain why in your output.',
    comments: rows.map((r) => ({
      id: r.id,
      parentId: r.parentId,
      filePath: r.filePath,
      lineRange: (r.lineRange as { startLine: number; endLine: number } | null) ?? null,
      body: r.body,
      author: r.user.name ?? r.user.email,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

/**
 * After a Coder step (#333), check whether any of its changesets
 * touched files outside the planner's "Files to touch" list. Emits an
 * AGENT_DECISION event when out-of-scope edits exist so the reviewer
 * agent (#334) can route the changeset back for revision. Silently
 * skips when no plan is available (legacy / non-multi-agent runs).
 */
async function emitOutOfScopeIfAny(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentKind: string;
  eventlog: Eventlog;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, stepId, agentKind, eventlog } = opts;
  // Find the latest plan in this run. Same query shape as
  // synthesizeAgentInput for the coder.
  const planStep = await withTenant(organizationId, (tx) =>
    tx.agentStep.findFirst({
      where: {
        workflowRun: { dailyRunId: runId },
        agentKind: PLANNER_AGENT_KIND,
        status: STEP_DONE,
        output: { not: undefined },
      },
      orderBy: { finishedAt: 'desc' },
      select: { output: true },
    }),
  );
  const planMarkdown =
    (planStep?.output as { planMarkdown?: string } | null)?.planMarkdown ?? null;
  if (!planMarkdown) return;

  const parsed = parsePlanPaths(planMarkdown);
  if (!parsed) return;

  // Look up changesets created in this run; compare their `filesChanged`
  // against the allowed set. We trust the existing riskScoreBreakdown
  // path-list rather than re-reading the diff.
  const changesets = await withTenant(organizationId, (tx) =>
    tx.changeset.findMany({
      where: { projectId, dailyRunId: runId },
      select: { id: true, riskScoreBreakdown: true },
    }),
  );
  const outOfScope: Array<{ changesetId: string; paths: string[] }> = [];
  for (const cs of changesets) {
    const paths =
      (cs.riskScoreBreakdown as { paths?: string[] } | null)?.paths ?? [];
    const touchedOutside = paths.filter((p) => !parsed.filesToTouch.includes(p));
    if (touchedOutside.length > 0) {
      outOfScope.push({ changesetId: cs.id, paths: touchedOutside });
    }
  }
  if (outOfScope.length === 0) return;

  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: stepId,
    type: 'AGENT_DECISION',
    actor: { kind: 'agent', id: stepId, agentKind },
    payload: { kind: 'out_of_scope_edit', allowedFiles: parsed.filesToTouch, offending: outOfScope },
  });
}

/**
 * Demo-mode placeholder changeset (#373). The stub coder never calls
 * `repo.git.commit`, so no Changeset row is created via the normal
 * skill path. We synthesize a minimal Changeset here so the careful
 * chain produces a visible artifact for the run-detail page +
 * Changesets list, and so the Reviewer step that follows has
 * something to reason about (its verdict is canned anyway under
 * stub mode).
 *
 * Pulls the why-paragraph from the most recent planner step's output
 * for verisimilitude — the seeded sample run (#362) does the same
 * thing statically.
 *
 * Idempotent within a run: skips silently when a Changeset already
 * exists for this workflowRunId. That happens on coder loop-back
 * rounds — the first round created the placeholder, retries don't
 * need to duplicate it.
 */
async function synthesizeStubChangeset(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  eventlog: Eventlog;
}): Promise<void> {
  const { organizationId, projectId, runId, workflowRunId, stepId, eventlog } = opts;
  const existing = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({ where: { workflowRunId }, select: { id: true } }),
  );
  if (existing) return;

  const planStep = await withTenant(organizationId, (tx) =>
    tx.agentStep.findFirst({
      where: {
        workflowRun: { dailyRunId: runId },
        agentKind: PLANNER_AGENT_KIND,
        status: STEP_DONE,
      },
      orderBy: { finishedAt: 'desc' },
      select: { output: true },
    }),
  );
  const planSnippet = ((planStep?.output as { planMarkdown?: string } | null)?.planMarkdown ?? '')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .slice(0, 4)
    .join('\n');

  const changesetId = `cs-demo-stub-${stepId.slice(0, 8)}`;
  const branch = `stub/demo-${stepId.slice(0, 8)}`;
  await withTenant(organizationId, (tx) =>
    tx.changeset.create({
      data: {
        id: changesetId,
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        title: 'Stub: sample multi-agent change (demo mode)',
        whyParagraph:
          planSnippet ||
          'Synthesized placeholder for demo-mode runs. The stub coder does not edit files; this row exists so the careful chain produces a visible artifact.',
        branch,
        status: 'proposed',
        riskChip: 'low',
        estimatedUsd: 0,
      },
    }),
  );
  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: stepId,
    changesetId,
    type: 'CHANGESET_OPENED',
    actor: { kind: 'agent', id: stepId, agentKind: CODER_AGENT_KIND },
    payload: { changesetId, title: 'Stub: sample multi-agent change (demo mode)', stub: true },
  });
}

/**
 * Compute the step's effective budget spec for #351 per-kind run
 * budgets. Loads the kind's prior model-turn spend from this workflow
 * run and delegates the clamp math to `clampBudgetForRun` so the
 * arithmetic can be unit-tested in domain without a DB.
 */
async function computeEffectiveBudget(opts: {
  organizationId: string;
  workflowRunId: string;
  agentKind: string;
  /**
   * Prior spend is counted per agent, not per kind: specialist
   * reviewers share the `Reviewer` kind with the main reviewer but each
   * has its own runBudget.
   */
  agentRef: string;
  perStep?: { tokens?: number; usd?: number };
  runBudget?: { tokens?: number; usd?: number };
}): Promise<{ tokens?: number; usd?: number } | undefined> {
  const { organizationId, workflowRunId, agentKind, agentRef, perStep, runBudget } = opts;
  if (!runBudget) return perStep;

  const priorTurns = (
    await withTenant(organizationId, (tx) =>
      tx.modelTurn.findMany({
        where: { step: { workflowRunId, agentKind } },
        select: {
          inputTokens: true,
          outputTokens: true,
          cacheWriteTokens: true,
          usdEstimate: true,
          step: { select: { input: true } },
        },
      }),
    )
  ).filter((t) => ((t.step?.input as { agentRef?: string } | null)?.agentRef ?? agentRef) === agentRef);
  // New tokens only: cache reads aren't counted again every turn (#888).
  const priorTokens = priorTurns.reduce((sum, t) => sum + budgetTokens(t), 0);
  const priorUsd = priorTurns.reduce((sum, t) => sum + Number(t.usdEstimate), 0);

  return clampBudgetForRun({
    perStep,
    runBudget,
    prior: { tokens: priorTokens, usd: priorUsd },
  });
}
