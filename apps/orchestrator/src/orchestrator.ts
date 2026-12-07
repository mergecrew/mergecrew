import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  ORG_SPEND_LIMIT_REACHED,
  dispatchGeneration,
  issueStepDispatch,
  lockStepIfCurrent,
  orgSpendLimitStatus,
  QUEUED_TASK_ORDER,
  spendLimitReachedMessage,
  updateStepIfCurrent,
  withTenant,
  type StepDispatch,
} from '@mergecrew/db';
import { RUN_CANCEL_CHANNEL, type Eventlog, type RunCancelMessage } from '@mergecrew/eventlog';
import type { GraphDefinition, MergecrewConfig } from '@mergecrew/domain';
import {
  CAREFUL_GRAPH,
  ROSTER_GRAPH,
  GRAPH_END,
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  BACKLOG_MODE,
  BRANCH_UPDATE_MAX_ATTEMPTS,
  PLANNING_AGENT_KINDS,
  RUN_BUDGET_EXHAUSTED,
  effectiveOrgConcurrencyCap,
  findGraphEntryNode,
  findNextGraphNode,
  getNodeAgents,
  graphEntryForWorkflow,
  isBacklogModeOutput,
  isPlanGapOutput,
  planGapText,
  STEP_JOB_RETENTION,
  branchUpdateHandsBack,
  branchUpdateOf,
  branchUpdateOutcomeOf,
  branchUpdateResultOf,
  branchUpdateReviewChain,
  nextBranchUpdateStep,
  workflowReviewerRefs,
  type BranchUpdateGaveUpReason,
  STEP_QUEUE_EVENTS_MAX_LEN,
  newRunIdForDate,
  nextSpecialistReviewer,
  parseAndValidateGraphYaml,
  isPlanningKind,
  profilesPickWorkflows,
  resolveAgentByRef,
  runBatchOf,
  runOptionsOf,
  runTaskColumns,
  selectRunWorkflow,
  shortId,
  specialistReviewerRefs,
  type RunWorkflowChoice,
} from '@mergecrew/domain';

// Mirrors agent-runtime's exported kind constants. Inlined here (rather
// than imported from `@mergecrew/agent-runtime`) so the orchestrator
// doesn't pull the langgraph runtime into its dependency tree just to
// branch on a handful of string literals.
const REVIEWER_KIND = 'Reviewer';
const CODER_KIND = 'Coder';
const PLANNER_KIND = 'Planner';
// Longest PLAN_GAP text a PLAN_GAP_REPORTED event keeps.
const PLAN_GAP_EVENT_TEXT_MAX = 8_000;
// Roster kinds the dispatcher routes on (#516, V2.af). The full
// catalog lives in `@mergecrew/agent-runtime`; only the kinds whose
// outputs the orchestrator switches on (or whose loop caps it counts)
// need a constant here.
const DISCOVERY_KIND = 'Discovery';
const QA_KIND = 'QA';
const PM_KIND = 'PM';
import { emailEnabledFromEnv } from '@mergecrew/adapters-comms';
import { defaultConfig } from '@mergecrew/config-yaml';
import { syncLifecycleFromRepo } from './lifecycle-sync.js';
import {
  MAX_CONSECUTIVE_RATE_LIMIT_PAUSES,
  consecutiveRateLimitPauses,
  rateLimitRetriesExhaustedReason,
  rateLimitWake,
} from './rate-limit-pause.js';
import { dispatchSlackDigest } from './digest-slack.js';
import { dispatchEmailDigest } from './digest-email.js';
import { handleSlackInteractivity } from './slack-interactivity.js';
import { handleSentryWebhook } from './sentry-webhook.js';
import { handleIssuesWebhook } from './github-issue-sync.js';
import { handlePullRequestWebhook } from './approval-pr-sync.js';
import { telemetry } from './telemetry.js';
import { effectiveRunnerKind } from './runner-trust.js';
import { TERMINAL_STATUSES, runOutcome, workflowOutcome } from './run-outcome.js';
import { handBackBranchUpdate, type StartBranchUpdate } from './branch-update.js';

/** graphNodeKey of every step of a branch update run (routed by dispatchBranchUpdateNext). */
const BRANCH_UPDATE_NODE = 'branch_update';

/**
 * The definition for an agent ref, resolved the way the runner does:
 * the lifecycle's own agents, then the careful-profile stock agents,
 * then the default roster's definition for a built-in ref (discovery,
 * pm, ...) the lifecycle names without defining. Lifecycles are stored
 * as written (saved from the Lifecycle page or synced from the repo),
 * not merged with the default, so the fallback lives here.
 */
let defaultAgents: MergecrewConfig['agents'] | null = null;
export function agentDefinitionFor(cfg: MergecrewConfig, agentRef: string) {
  const own = resolveAgentByRef(cfg.agents, agentRef);
  if (own) return own;
  defaultAgents ??= defaultConfig().agents ?? {};
  return defaultAgents[agentRef];
}

interface OrchestratorDeps {
  connection: Redis;
  eventlog: Eventlog;
  logger: Logger;
  /** Publishes run cancellations to the runners (RUN_CANCEL_CHANNEL). */
  pubsub?: { publish(channel: string, payload: unknown): Promise<void> };
}

/**
 * Why the system cancelled a run whose next "Run now" batch run should
 * still start (nobody asked to stop the batch): its task was gone, or
 * its GitHub issue turned out to be closed or taken by someone else when
 * the run claimed it.
 */
const BATCH_CONTINUES_REASONS = new Set(['task_unavailable', 'issue_claimed', 'issue_closed']);

export class Orchestrator {
  /**
   * Trusted-org `instance_builtin` queue. Consumed by the existing
   * supervisor (`apps/runner`) using whatever the deployment's
   * `RUNNER_SANDBOX` env points at. Renamed from the legacy single
   * `runner.step` queue per ADR-0005; a one-release bridge worker on
   * the legacy name lives in `apps/runner/src/main.ts`.
   */
  private runnerInstance: Queue;
  private wake: Queue;
  private digestSlack: Queue;
  private digestEmail: Queue;
  private orgCapWaitQueue: Queue;
  private workspaceCleanupQueue: Queue;

  private runDueQueue: Queue;

  constructor(private deps: OrchestratorDeps) {
    this.runDueQueue = new Queue('run.due', { connection: deps.connection });
    this.runnerInstance = new Queue('runner.step.instance', {
      connection: deps.connection,
      streams: { events: { maxLen: STEP_QUEUE_EVENTS_MAX_LEN } },
    });
    this.wake = new Queue('orchestrator.rate-limit.resume', { connection: deps.connection });
    this.digestSlack = new Queue('digest.slack', { connection: deps.connection });
    this.digestEmail = new Queue('digest.email', { connection: deps.connection });
    this.orgCapWaitQueue = new Queue('orchestrator.org-cap-wait', { connection: deps.connection });
    this.workspaceCleanupQueue = new Queue('runner.workspace-cleanup', { connection: deps.connection });
  }

  /**
   * Raw Redis list key for an org's agent queue (V2.af / #766,
   * ADR-0005). Not a BullMQ queue — long-poll BRPOP is the consumer
   * pattern and we skip BullMQ's active/completed bookkeeping on this
   * path because the agent owns its heartbeat + outcome reply cycle.
   *
   * KEEP IN SYNC WITH `apps/api/src/modules/runner-agent/runner-agent.service.ts`.
   */
  private agentQueueKey(organizationId: string): string {
    return `runner-agent:queue:${organizationId}`;
  }

  /**
   * Per-run dispatch (ADR-0005). Reads the org's runner profile and
   * either enqueues to the right queue or fails the step closed with
   * `runner_not_configured` (ADR-0008). Replaces the old direct
   * `this.runner.add('step', …)` calls so every dispatch site goes
   * through the same gate.
   */
  private async enqueueRunnerStep(args: {
    organizationId: string;
    projectId: string;
    runId: string;
    workflowRunId: string;
    stepId: string;
    agentRef: string;
  }): Promise<void> {
    const profile = await withTenant(args.organizationId, (tx) =>
      tx.runnerProfile.findUnique({
        where: { organizationId: args.organizationId },
        select: { kind: true },
      }),
    );
    // Orgs created before the V2.af migration are backfilled to
    // `instance_builtin`; orgs created after the migration without an
    // explicit profile fall through to `none` here so the failure mode
    // matches a freshly-onboarded tenant who hasn't configured a runner.
    // Trust is re-checked against the org-UUID allowlist on every
    // dispatch (ADR-0006): an `instance_builtin` row for an org that is
    // not trusted *now* fails closed instead of reaching the host runner.
    const kind = effectiveRunnerKind(profile?.kind ?? 'none', args.organizationId);
    const payload = { ...args };
    // Step-scoped credential for the supervisor only (see
    // @mergecrew/db step-credential): the runner trades it with the API
    // for this step's secrets and GitHub tokens. Never put it in the BYO
    // agent's claim below. Issuing it bumps the step's credential
    // generation, so the credential of any earlier dispatch of this step
    // stops working and every write the earlier runner makes about the
    // step is dropped (credentialGeneration, see @mergecrew/db
    // step-dispatch). It lives for the step's max lifetime on this kind
    // of runner plus a margin.
    const issueCredential = (executor: 'local' | 'remote') =>
      withTenant(args.organizationId, (tx) =>
        issueStepDispatch(tx, {
          stepId: args.stepId,
          organizationId: args.organizationId,
          projectId: args.projectId,
          executor,
        }),
      );

    if (kind === 'instance_builtin') {
      const dispatch = await issueCredential('local');
      this.deps.logger.info(
        { organizationId: args.organizationId, kind, queue: 'runner.step.instance' },
        'runner.profile_dispatch',
      );
      await this.runnerInstance.add(
        'step',
        { ...payload, ...dispatch },
        { ...STEP_JOB_RETENTION, attempts: 1 },
      );
      return;
    }

    if (
      kind === 'agent' ||
      kind === 'fargate_byo' ||
      kind === 'github_actions'
    ) {
      // V2.ag (steps 4 + 6 + 7 / ADR-0009 / #786 / #772): all three
      // remote-agent kinds dispatch identically from here. The
      // supervisor reads the executor marker and does any
      // pre-runStep setup (ECS launch for fargate-byo, GHA
      // workflow_dispatch for github-actions) before constructing
      // HttpSandboxDriver.
      //
      //   - runner.step.instance (BullMQ) → supervisor consumes.
      //   - runner-agent:queue:<orgId> (raw list) → the agent that
      //     gets launched picks up the claim and switches to
      //     sandbox-ops mode.
      const agentKey = this.agentQueueKey(args.organizationId);
      const executor =
        kind === 'fargate_byo'
          ? 'fargate-byo'
          : kind === 'github_actions'
          ? 'github-actions'
          : 'agent';
      this.deps.logger.info(
        {
          organizationId: args.organizationId,
          kind,
          supervisorQueue: 'runner.step.instance',
          agentKey,
          executor,
        },
        'runner.profile_dispatch',
      );
      const dispatch = await issueCredential('remote');
      await this.deps.connection.lpush(agentKey, JSON.stringify(payload));
      await this.runnerInstance.add(
        'step',
        { ...payload, executor, ...dispatch },
        { removeOnComplete: 1000, removeOnFail: 1000, attempts: 1 },
      );
      return;
    }

    // `none` — no working consumer; fail closed instead of stuffing
    // a queue with jobs that will never be picked up.
    await this.failStepNoRunner(args, kind);
  }

  private async failStepNoRunner(
    args: {
      organizationId: string;
      projectId: string;
      runId: string;
      workflowRunId: string;
      stepId: string;
      agentRef: string;
    },
    kind: string,
  ): Promise<void> {
    this.deps.logger.warn(
      { organizationId: args.organizationId, runId: args.runId, stepId: args.stepId, kind },
      'runner.profile_dispatch: runner_not_configured — failing step',
    );
    const reason = kind === 'none' ? 'runner_not_configured' : `runner_${kind}_not_supported`;
    await withTenant(args.organizationId, (tx) =>
      tx.agentStep.update({
        where: { id: args.stepId },
        data: {
          status: 'failed',
          failureReason: reason,
          finishedAt: new Date(),
        },
      }),
    );
    await this.deps.eventlog.emit({
      organizationId: args.organizationId,
      projectId: args.projectId,
      dailyRunId: args.runId,
      workflowRunId: args.workflowRunId,
      agentStepId: args.stepId,
      type: 'AGENT_STEP_FAILED',
      actor: { kind: 'system' },
      payload: { reason, agentRef: args.agentRef },
    });
  }

  // ─── 1. Run start ───────────────────────────────────────────────────────

  async handleRunDue(data: {
    organizationId: string;
    projectId: string;
    /**
     * When the API pre-created a pending DailyRun (#407, V2.aj), it
     * passes the row's id here. The handler flips it pending → running
     * instead of creating a new row, so the API can hand the operator
     * a runId to redirect to immediately. Unset for cron-scheduled
     * runs and any legacy enqueue path; the handler keeps creating its
     * own row in that case.
     */
    runId?: string;
    manual?: boolean;
  }): Promise<void> {
    const { organizationId, projectId } = data;

    // Operator kill switch (#625), defensive check. Pause could have
    // flipped on between the API enqueue and this dispatch — the cron
    // tick and runNow both check first, but a queued job that arrives
    // mid-pause must not burn LLM tokens *or* a GitHub API call against
    // the rate-limit window. Check happens before the
    // `syncLifecycleFromRepo` call below so a paused project doesn't
    // waste a GitHub request (#639).
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findUnique({
        where: { id: projectId },
        include: {
          organization: { select: { runsPausedAt: true, runsPauseReason: true } },
        },
      }),
    );
    if (!project) return;
    if (project.organization.runsPausedAt || project.runsPausedAt) {
      const scope = project.organization.runsPausedAt ? 'org' : 'project';
      const reason =
        project.organization.runsPausedAt
          ? project.organization.runsPauseReason
          : project.runsPauseReason;
      this.deps.logger.warn(
        { projectId, projectSlug: project.slug, scope, reason },
        'run.due aborted: runs paused',
      );
      if (data.runId) {
        // Keep what the run was started with (options, batch) next to
        // the cancel reason.
        const prior = await withTenant(organizationId, (tx) =>
          tx.dailyRun.findUnique({ where: { id: data.runId! }, select: { metadata: true } }),
        );
        await withTenant(organizationId, (tx) =>
          tx.dailyRun.update({
            where: { id: data.runId! },
            data: {
              status: 'cancelled',
              finishedAt: new Date(),
              metadata: {
                ...((prior?.metadata ?? {}) as Record<string, unknown>),
                manual: !!data.manual,
                cancelReason: 'paused',
                pauseScope: scope,
              } as any,
            },
          }),
        );
        await this.deps.eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: data.runId,
          type: 'RUN_CANCELLED',
          actor: { kind: 'system' },
          payload: { reason: 'paused', scope },
        });
        // Later runs of the same "Run now" batch would only be cancelled
        // one by one as each comes due; stop them now.
        await this.cancelRestOfBatch(organizationId, projectId, data.runId, 'paused');
      }
      return;
    }

    // Org monthly spend limit (#888, $100 unless the org set its own or
    // turned it off). Run now and the cron tick check first; this catches
    // a queued run that comes due after the limit was reached.
    const spendLimit = await withTenant(organizationId, (tx) => orgSpendLimitStatus(tx, organizationId));
    if (spendLimit.reached) {
      const message = spendLimitReachedMessage(spendLimit);
      this.deps.logger.warn(
        { projectId, projectSlug: project.slug, limitUsd: spendLimit.limitUsd },
        'run.due aborted: org monthly spend limit reached',
      );
      if (data.runId) {
        const prior = await withTenant(organizationId, (tx) =>
          tx.dailyRun.findUnique({ where: { id: data.runId! }, select: { metadata: true } }),
        );
        await withTenant(organizationId, (tx) =>
          tx.dailyRun.update({
            where: { id: data.runId! },
            data: {
              status: 'cancelled',
              finishedAt: new Date(),
              metadata: {
                ...((prior?.metadata ?? {}) as Record<string, unknown>),
                manual: !!data.manual,
                cancelReason: ORG_SPEND_LIMIT_REACHED,
                cancelDetail: message,
              } as any,
            },
          }),
        );
        await this.deps.eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: data.runId,
          type: 'RUN_CANCELLED',
          actor: { kind: 'system' },
          payload: { reason: ORG_SPEND_LIMIT_REACHED, detail: message },
        });
        await this.cancelRestOfBatch(organizationId, projectId, data.runId, ORG_SPEND_LIMIT_REACHED);
      }
      return;
    }

    // Pull the project's mergecrew.yaml from its repo and persist a new
    // Lifecycle version if it changed. Best-effort — failures fall through
    // to whatever lifecycle version is already in the DB. Done AFTER the
    // pause check so a paused project doesn't waste the GitHub call.
    const sync = await syncLifecycleFromRepo({
      organizationId,
      projectId,
      logger: this.deps.logger,
    }).catch((err) => {
      this.deps.logger.warn({ err: err?.message ?? err, projectId }, 'lifecycle-sync: unexpected error');
      return null;
    });
    const configNotApplied = sync && !sync.synced && sync.message ? sync.message : null;

    const lc = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
    );
    if (!lc) {
      // Defensive: the API (RunService.runNow) and the cron tick both
      // refuse to enqueue when there's no lifecycle, so reaching this
      // branch means either a hand-enqueued job or a race where the
      // lifecycle was deleted between the precondition check and here.
      // Log with the project slug so the operator can grep for it.
      this.deps.logger.warn(
        { projectId, projectSlug: project.slug },
        'run.due aborted: project has no lifecycle (save mergecrew.yaml from the Lifecycle page to enable runs)',
      );
      return;
    }

    // If the API pre-created a pending DailyRun, that row IS this
    // run — pick it up rather than treating it as an inflight blocker.
    // Otherwise apply the usual "one run at a time per project" guard.
    let run: { id: string; projectId: string; status: string; metadata: unknown } | null = null;
    if (data.runId) {
      const preCreated = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findUnique({ where: { id: data.runId! } }),
      );
      if (preCreated && preCreated.status === 'pending') {
        // A run started on a picked task (Run now options) runs only for
        // that task: if it was cancelled or taken by another run while
        // this one waited its turn, skip the run instead of letting the
        // Planner fall back to some other queued task.
        if (await this.skipIfTaskGone(organizationId, projectId, preCreated)) return;
        run = await withTenant(organizationId, (tx) =>
          tx.dailyRun.update({
            where: { id: preCreated.id },
            data: {
              status: 'running',
              startedAt: new Date(),
              // Dry run is decided once, as the run starts (runDryRunOf).
              metadata: {
                ...((preCreated.metadata ?? {}) as Record<string, unknown>),
                dryRun: project.dryRun,
              } as any,
            },
          }),
        );
      } else if (preCreated) {
        this.deps.logger.info(
          { runId: preCreated.id, status: preCreated.status },
          'run.due: pre-created run already advanced; skipping',
        );
        return;
      }
    }

    if (!run) {
      const inflight = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findFirst({
          where: { projectId, status: { in: ['pending', 'running', 'paused_rate_limit', 'paused_gate'] } },
          orderBy: { scheduledAt: 'desc' },
        }),
      );
      if (inflight) {
        this.deps.logger.info({ runId: inflight.id }, 'run already in flight; skipping');
        return;
      }

      run = await withTenant(organizationId, (tx) =>
        tx.dailyRun.create({
          data: {
            organizationId,
            projectId,
            lifecycleId: lc.id,
            scheduledAt: new Date(),
            status: 'running',
            startedAt: new Date(),
            metadata: { manual: !!data.manual, dryRun: project.dryRun },
          },
        }),
      );
    }
    await withTenant(organizationId, (tx) =>
      tx.dailyRun.update({ where: { id: run.id }, data: { id: run.id } }), // no-op; placeholder
    );

    const cfg = lc.parsed as MergecrewConfig;
    await this.recordRunTask(organizationId, projectId, run.id, project, cfg);
    const choice = await this.chooseRunWorkflow(organizationId, projectId, run.id, cfg);

    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: run.id,
      type: 'RUN_STARTED',
      actor: { kind: 'system' },
      payload: {
        manual: !!data.manual,
        lifecycleVersion: lc.version,
        ...(project.dryRun ? { dryRun: true } : {}),
        ...this.runStartPayload(run),
        ...(choice?.profile
          ? { workflow: { id: choice.workflowId, profile: choice.profile } }
          : {}),
      },
    });
    if (configNotApplied) {
      // The repo's mergecrew.yaml didn't parse; say so on the run, not
      // just in the orchestrator log.
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: run.id,
        type: 'CONFIG_NOT_APPLIED',
        actor: { kind: 'system' },
        payload: {
          path: 'mergecrew.yaml',
          message: configNotApplied,
          lifecycleVersion: lc.version,
        },
      });
    }

    if (!choice) return;
    await this.startWorkflow(organizationId, projectId, run.id, choice.workflowId, undefined, {
      pickedByProfile: !!choice.profile,
    });
  }

  /**
   * The workflow the run starts with: the one its task's budget profile
   * names (`budgetProfiles.<name>.workflow`), else the first. The task is
   * the one the run will take: the task saved on the run (Run now on a
   * task, or recordRunTask), else the next queued one in claim order. A
   * profile's choice is recorded on `daily_runs.metadata.workflow` (the
   * runner reads it) and the run's task is pointed at that task, so the
   * claim and the budget profile see the same one. No task queued, a
   * plan-only run, or an error: the first workflow.
   */
  private async chooseRunWorkflow(
    organizationId: string,
    projectId: string,
    runId: string,
    cfg: MergecrewConfig,
  ): Promise<RunWorkflowChoice | null> {
    const first = cfg.lifecycle?.workflows?.[0];
    if (!first) return null;
    const fallback = { workflowId: first.id, profile: null };
    if (!profilesPickWorkflows(cfg)) return fallback;
    try {
      const run = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findUnique({
          where: { id: runId },
          select: { metadata: true, taskIntentId: true },
        }),
      );
      if (!run) return fallback;
      const options = runOptionsOf(run.metadata);
      const task =
        (run.taskIntentId
          ? await withTenant(organizationId, (tx) =>
              tx.intentInboxItem.findFirst({
                where: { id: run.taskIntentId!, projectId, status: INTENT_STATUS_QUEUED },
                select: { id: true, body: true },
              }),
            )
          : null) ??
        (await withTenant(organizationId, (tx) =>
          tx.intentInboxItem.findFirst({
            where: { projectId, status: INTENT_STATUS_QUEUED },
            orderBy: QUEUED_TASK_ORDER,
            select: { id: true, body: true },
          }),
        ));
      const choice = selectRunWorkflow(cfg, {
        taskBody: task?.body ?? null,
        budgetProfile: options.budgetProfile,
        planOnly: options.planOnly,
      });
      if (!task || !choice?.profile || choice.workflowId === first.id) return fallback;
      await withTenant(organizationId, (tx) =>
        tx.dailyRun.update({
          where: { id: runId },
          data: {
            metadata: {
              ...((run.metadata ?? {}) as Record<string, unknown>),
              workflow: { id: choice.workflowId, profile: choice.profile, intentId: task.id },
            } as any,
            ...(run.taskIntentId === task.id ? {} : runTaskColumns(task)),
          },
        }),
      );
      this.deps.logger.info(
        { runId, workflowId: choice.workflowId, profile: choice.profile },
        'run.due: budget profile picked the workflow',
      );
      return choice;
    } catch (err) {
      this.deps.logger.warn(
        { runId, err: (err as Error)?.message ?? err },
        'run workflow: could not choose; using the first',
      );
      return fallback;
    }
  }

  /**
   * Save the task this run will work on (title + goal) on the run as it
   * starts, so the runs list and run page can say what the run is for
   * even if it stops before an agent picks the task up. A run started on
   * a specific task already has it (RunService.runNow). Otherwise it's
   * the oldest queued task — the one the Planner / PM claims — and only
   * when the run's agents include a Planner or PM: other runs don't take
   * tasks and stay untitled (a no-plan workflow's run gets its task in
   * chooseRunWorkflow). The runner corrects it when the claim lands on a
   * different task (intent-claim.ts).
   */
  private async recordRunTask(
    organizationId: string,
    projectId: string,
    runId: string,
    project: { graphProfile: string; graphYaml: string | null },
    cfg: MergecrewConfig,
  ): Promise<void> {
    try {
      const current = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findUnique({ where: { id: runId }, select: { taskIntentId: true, taskTitle: true } }),
      );
      if (!current || current.taskIntentId || current.taskTitle) return;
      if (!this.runTakesTasks(project, cfg, runId)) return;
      const intent = await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findFirst({
          where: { projectId, status: INTENT_STATUS_QUEUED },
          orderBy: QUEUED_TASK_ORDER,
          select: { id: true, body: true },
        }),
      );
      if (!intent) return;
      await withTenant(organizationId, (tx) =>
        tx.dailyRun.updateMany({
          where: { id: runId, taskIntentId: null, taskTitle: null },
          data: runTaskColumns(intent),
        }),
      );
    } catch (err) {
      // Best-effort: a run without a recorded task still runs.
      this.deps.logger.warn({ runId, err: (err as Error)?.message ?? err }, 'run task: could not record');
    }
  }

  // ─── Run now options (plan-only, batches, picked tasks) ──────────────────

  /** What the run was started with, for the RUN_STARTED event. */
  private runStartPayload(run: { metadata: unknown }): Record<string, unknown> {
    const options = runOptionsOf(run.metadata);
    const batch = runBatchOf(run.metadata);
    return {
      ...(Object.keys(options).length > 0
        ? {
            runOptions: {
              ...(options.budgetProfile ? { budgetProfile: options.budgetProfile } : {}),
              ...(options.usdCap !== undefined ? { usdCap: options.usdCap } : {}),
              ...(options.planOnly ? { planOnly: true } : {}),
              ...(options.instruction ? { instruction: true } : {}),
            },
          }
        : {}),
      ...(batch ? { batch } : {}),
    };
  }

  /**
   * A pending run started on a picked task whose task is no longer
   * queued (cancelled, or another run took it while this one waited its
   * turn in a batch): end it as cancelled without spending anything and
   * move on to the next run of its batch. Returns true when skipped.
   */
  private async skipIfTaskGone(
    organizationId: string,
    projectId: string,
    run: { id: string; metadata: unknown; taskIntentId: string | null },
  ): Promise<boolean> {
    const meta = (run.metadata ?? {}) as Record<string, unknown>;
    if (!meta.runOptions || !run.taskIntentId) return false;
    const task = await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: { id: run.taskIntentId!, projectId },
        select: { status: true },
      }),
    );
    if (task?.status === INTENT_STATUS_QUEUED) return false;
    const flipped = await withTenant(organizationId, (tx) =>
      tx.dailyRun.updateMany({
        where: { id: run.id, status: 'pending' },
        data: {
          status: 'cancelled',
          finishedAt: new Date(),
          metadata: { ...meta, cancelReason: 'task_unavailable' } as any,
        },
      }),
    );
    if (flipped.count === 0) return true;
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: run.id,
      type: 'RUN_CANCELLED',
      actor: { kind: 'system' },
      payload: { reason: 'task_unavailable', taskStatus: task?.status ?? 'missing' },
    });
    this.deps.logger.info({ runId: run.id }, 'run.due: picked task no longer queued; run skipped');
    await this.startNextInBatch(organizationId, projectId, run.id);
    return true;
  }

  /**
   * Start the next pending run of the run's batch, if any. A batch runs
   * one run at a time, in order: each one starts when the one before it
   * ended (whatever its outcome). A run a person cancelled stops the
   * rest of its batch instead.
   */
  private async startNextInBatch(organizationId: string, projectId: string, runId: string): Promise<void> {
    try {
      const run = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findUnique({ where: { id: runId }, select: { status: true, metadata: true } }),
      );
      const batch = runBatchOf(run?.metadata);
      if (!run || !batch) return;
      const meta = (run.metadata ?? {}) as Record<string, unknown>;
      if (run.status === 'cancelled' && !BATCH_CONTINUES_REASONS.has(String(meta.cancelReason ?? ''))) {
        await this.cancelRestOfBatch(organizationId, projectId, runId, 'batch_cancelled');
        return;
      }
      const inBatch = { path: ['batch', 'id'], equals: batch.id };
      // Called again for a run that already ended (a late step reply):
      // another run of the batch is already going, so don't start a
      // second one next to it.
      const going = await withTenant(organizationId, (tx) =>
        tx.dailyRun.count({
          where: { projectId, status: { in: ['running', 'paused_rate_limit', 'paused_gate'] }, metadata: inBatch },
        }),
      );
      if (going > 0) return;
      const next = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findFirst({
          where: { projectId, status: 'pending', metadata: inBatch },
          orderBy: { scheduledAt: 'asc' },
          select: { id: true },
        }),
      );
      if (!next) return;
      await this.runDueQueue.add(
        'run.due',
        { organizationId, projectId, runId: next.id, manual: true },
        // One job per run, so a repeated hand-off can't start it twice.
        { jobId: `batch-run-${next.id}`, removeOnComplete: 1000, removeOnFail: 1000 },
      );
    } catch (err) {
      this.deps.logger.warn({ runId, err: (err as Error)?.message ?? err }, 'batch: could not start the next run');
    }
  }

  /**
   * Cancel a run that is still going, from the system side: the issue
   * sync found the run's GitHub issue closed or already taken when the
   * run claimed it. The run ends `cancelled` with `reason` in its
   * metadata and a RUN_CANCELLED event, and the runners abort its
   * in-flight step, as when a person cancels it. The aborted step's
   * reply then ends the run's workflow as usual (workspace cleanup, and
   * the next run of a "Run now" batch starts). Returns false when the
   * run had already ended.
   */
  async cancelRunForReason(args: {
    organizationId: string;
    projectId: string;
    runId: string;
    reason: 'issue_claimed' | 'issue_closed';
  }): Promise<boolean> {
    const { organizationId, projectId, runId, reason } = args;
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findFirst({ where: { id: runId, projectId }, select: { metadata: true } }),
    );
    if (!run) return false;
    const flipped = await withTenant(organizationId, (tx) =>
      tx.dailyRun.updateMany({
        where: { id: runId, status: { notIn: ['done', 'failed', 'cancelled'] } },
        data: {
          status: 'cancelled',
          finishedAt: new Date(),
          metadata: { ...((run.metadata ?? {}) as Record<string, unknown>), cancelReason: reason } as any,
        },
      }),
    );
    if (flipped.count === 0) return false;
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      type: 'RUN_CANCELLED',
      actor: { kind: 'system' },
      payload: { reason },
    });
    const msg: RunCancelMessage = { organizationId, runId, reason };
    await this.deps.pubsub?.publish(RUN_CANCEL_CHANNEL, msg).catch((err) =>
      this.deps.logger.warn({ runId, err: (err as Error)?.message ?? err }, 'run cancel: publish failed'),
    );
    this.deps.logger.info({ runId, reason }, 'run cancelled: its GitHub issue was not available');
    void telemetry.emit(organizationId, 'run.completed', { status: 'cancelled' });
    return true;
  }

  /** Cancel the batch's runs that haven't started yet. */
  private async cancelRestOfBatch(
    organizationId: string,
    projectId: string,
    runId: string,
    reason: 'paused' | 'batch_cancelled' | typeof ORG_SPEND_LIMIT_REACHED,
  ): Promise<void> {
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } }),
    );
    const batch = runBatchOf(run?.metadata);
    if (!batch) return;
    const rest = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findMany({
        where: { projectId, status: 'pending', metadata: { path: ['batch', 'id'], equals: batch.id } },
        select: { id: true, metadata: true },
      }),
    );
    for (const r of rest) {
      const flipped = await withTenant(organizationId, (tx) =>
        tx.dailyRun.updateMany({
          where: { id: r.id, status: 'pending' },
          data: {
            status: 'cancelled',
            finishedAt: new Date(),
            metadata: { ...((r.metadata ?? {}) as Record<string, unknown>), cancelReason: reason } as any,
          },
        }),
      );
      if (flipped.count === 0) continue;
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: r.id,
        type: 'RUN_CANCELLED',
        actor: { kind: 'system' },
        payload: { reason },
      });
    }
  }

  /** True when the run was started as plan-only. */
  private async isPlanOnly(organizationId: string, runId: string): Promise<boolean> {
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } }),
    );
    return runOptionsOf(run?.metadata).planOnly === true;
  }

  /**
   * Work that follows a run ending, whatever path ended it: a plan-only
   * run hands its task back to the queue (it was planned, not built),
   * and a batch moves on to its next run.
   */
  private async afterRunEnded(organizationId: string, projectId: string, runId: string): Promise<void> {
    if (await this.isPlanOnly(organizationId, runId)) {
      const released = await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.updateMany({
          where: { projectId, pickedUpRunId: runId, status: INTENT_STATUS_PICKED_UP },
          data: { status: INTENT_STATUS_QUEUED, pickedUpRunId: null },
        }),
      ).catch(() => ({ count: 0 }));
      if (released.count > 0) {
        this.deps.logger.info({ runId, tasks: released.count }, 'plan-only run: task back in the queue');
      }
    }
    await this.startNextInBatch(organizationId, projectId, runId);
  }

  /** True when an agent in this run claims a queued task (Planner or PM). */
  private runTakesTasks(
    project: { graphProfile: string; graphYaml: string | null },
    cfg: MergecrewConfig,
    runId: string,
  ): boolean {
    const graph = this.resolveProjectGraph(project, cfg, { runId, workflowRunId: '' });
    const refs = graph
      ? Object.values(graph.graph.nodes).flatMap((n) => getNodeAgents(n))
      : (cfg.lifecycle?.workflows ?? []).flatMap((w) => w.agents ?? []);
    return refs.some((ref) => {
      const kind = agentDefinitionFor(cfg, ref)?.kind;
      return kind === PLANNER_KIND || kind === PM_KIND;
    });
  }

  // ─── 2. Workflow / step dispatch ────────────────────────────────────────

  async startWorkflow(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowId: string,
    parentWorkflowRunId?: string,
    /** The run's budget profile picked this workflow (see graphEntryForWorkflow). */
    opts?: { pickedByProfile?: boolean },
  ): Promise<string> {
    const wfr = await withTenant(organizationId, (tx) =>
      tx.workflowRun.create({
        data: {
          organizationId,
          dailyRunId: runId,
          workflowId,
          parentWorkflowRunId: parentWorkflowRunId ?? null,
          status: 'running',
          startedAt: new Date(),
        },
      }),
    );
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId: wfr.id,
      type: 'WORKFLOW_STARTED',
      actor: { kind: 'system' },
      payload: { workflowId },
    });

    // Dispatch one step per agent. The workflow's parsed config is fetched via the daily run's lifecycle.
    const lc = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({
        where: { projectId },
        orderBy: { version: 'desc' },
      }),
    );
    const cfg = (lc?.parsed ?? {}) as MergecrewConfig;
    const wf = cfg.lifecycle?.workflows?.find((w) => w.id === workflowId);
    if (!wf) {
      await this.completeWorkflow(organizationId, projectId, runId, wfr.id, 'no-such-workflow');
      return wfr.id;
    }

    // Graph-profile dispatch (#348, #350). For careful or custom-profile
    // projects, ignore the parallel `wf.agents` fan-out and chain through
    // the resolved GraphDefinition: dispatch the entry node only; each
    // step's completion drives the next (`onStepReply` calls
    // `dispatchGraphNext`). Operator-defined Planner/Coder/Reviewer
    // agents in `mergecrew.yaml` override the stock fallback by sharing
    // the same agentRef.
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findUnique({
        where: { id: projectId },
        select: { graphProfile: true, graphYaml: true },
      }),
    );
    const graph = this.resolveProjectGraph(project, cfg, { runId, workflowRunId: wfr.id });
    if (graph) {
      // A profile's workflow without a Planner enters past the planning node.
      const entry = opts?.pickedByProfile
        ? graphEntryForWorkflow(graph, wf, (ref) => agentDefinitionFor(cfg, ref)?.kind)
        : undefined;
      await this.dispatchGraphEntry(organizationId, projectId, runId, wfr.id, cfg, graph, entry);
      return wfr.id;
    }

    for (const agentRef of wf.agents) {
      await this.dispatchAgentStep(organizationId, projectId, runId, wfr.id, agentRef, cfg);
    }
    return wfr.id;
  }

  /**
   * Resolve the project's effective graph definition from its
   * `graphProfile` + (for custom) `graphYaml`. Returns null for the
   * legacy `fast` profile so the caller falls back to the parallel
   * `wf.agents` dispatch.
   *
   * Custom YAML is re-parsed on each call (cheap — the validator runs
   * on save and the YAML is small). A parse failure here means the row
   * was hand-edited or the validator regressed; we log and treat the
   * project as `fast` rather than failing the whole run.
   */
  private resolveProjectGraph(
    project: { graphProfile: string; graphYaml: string | null } | null,
    cfg: MergecrewConfig,
    ctx: { runId: string; workflowRunId: string },
  ): GraphDefinition | null {
    if (project?.graphProfile === 'careful') return CAREFUL_GRAPH;
    if (project?.graphProfile === 'roster') return ROSTER_GRAPH;
    if (project?.graphProfile === 'custom') {
      if (!project.graphYaml) {
        this.deps.logger.warn(
          { ...ctx },
          'custom graph dispatch: graphYaml is empty — falling back to fast/legacy parallel dispatch',
        );
        return null;
      }
      try {
        return parseAndValidateGraphYaml(project.graphYaml, {
          availableAgentRefs: Object.keys(cfg.agents ?? {}),
        });
      } catch (err) {
        this.deps.logger.warn(
          { ...ctx, err: (err as Error).message },
          'custom graph dispatch: graphYaml failed validation at dispatch time — falling back to legacy parallel dispatch',
        );
        return null;
      }
    }
    return null;
  }

  /**
   * Graph-driven successor dispatch (#348, #349). Called after a step
   * completes. Returns true when a follow-up step was queued — telling
   * the caller to skip `maybeAdvanceWorkflow` because the chain isn't
   * done. Returns false when no successor exists (step had no
   * graphNodeKey, or its graph node terminated at `__end__`), so the
   * caller falls through to normal workflow-advance logic.
   *
   * Reviewer routing (#349): when the completed step's graphNodeKey is
   * `reviewer`, the step's persisted `output.verdict` drives the
   * routing signal — `approve` ends the chain, `request_changes` loops
   * back to the coder. Loop-backs are capped at `REVIEW_LOOP_CAP`
   * rounds (default 3 coder passes total); the cap exhaustion path
   * emits `REVIEW_LOOP_EXHAUSTED` with the reviewer's last
   * requestedChanges and falls through to workflow advance so the
   * changeset surfaces to humans unchanged.
   */
  private async dispatchGraphNext(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
    stepId: string,
  ): Promise<boolean> {
    const step = await withTenant(organizationId, (tx) =>
      tx.agentStep.findUnique({
        where: { id: stepId },
        select: { graphNodeKey: true, input: true, output: true, agentKind: true },
      }),
    );
    if (!step?.graphNodeKey) return false;
    // A branch update run routes its own steps (Coder → reviewers).
    if (step.graphNodeKey === BRANCH_UPDATE_NODE) {
      return this.dispatchBranchUpdateNext(
        organizationId,
        projectId,
        runId,
        workflowRunId,
        stepId,
        step,
      );
    }
    // Plan-only run: the plan (or spec) is done; nothing after it runs.
    if (isPlanningKind(step.agentKind) && (await this.isPlanOnly(organizationId, runId))) return false;
    // Backlog mode: the Planner / PM filed issues instead of planning
    // code. The chain ends here whatever edges the graph has.
    if (isPlanningKind(step.agentKind) && isBacklogModeOutput(step.output)) return false;
    // A Planner or Coder that stopped with PLAN_GAP and nothing committed:
    // there is nothing to code or review, and going on would only hit the
    // same gap. The chain ends; the run finishes without a pull request.
    if (
      (step.agentKind === CODER_KIND || step.agentKind === PLANNER_KIND) &&
      isPlanGapOutput(step.output)
    ) {
      const changesets = await withTenant(organizationId, (tx) =>
        tx.changeset.count({ where: { dailyRunId: runId } }),
      );
      if (changesets === 0) {
        this.deps.logger.info({ runId, stepId }, 'PLAN_GAP with no changeset; ending the chain');
        // Recorded so the owner hears about it: the run page shows it,
        // and for a task from a GitHub issue the run's issue comment
        // quotes it when the run ends (issue-run-comments.ts).
        await this.deps.eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          agentStepId: stepId,
          type: 'PLAN_GAP_REPORTED',
          actor: { kind: 'system' },
          payload: {
            agentKind: step.agentKind,
            text: (planGapText(step.output) ?? '').slice(0, PLAN_GAP_EVENT_TEXT_MAX),
          },
        });
        return false;
      }
    }

    const project = await withTenant(organizationId, (tx) =>
      tx.project.findUnique({
        where: { id: projectId },
        select: { graphProfile: true, graphYaml: true },
      }),
    );
    const lc = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
    );
    const cfg = (lc?.parsed ?? {}) as MergecrewConfig;
    const graph = this.resolveProjectGraph(project, cfg, { runId, workflowRunId });
    if (!graph) return false;

    // Per-kind routing signals. We branch on agentKind (not
    // graphNodeKey) so a custom graph using arbitrary node names still
    // routes correctly as long as its node binds to an agent of the
    // expected kind.
    let signal: string | undefined;
    if (step.agentKind === REVIEWER_KIND) {
      const verdict = (step.output as { verdict?: string } | null)?.verdict;
      signal = verdict === 'approve' ? 'approve' : 'requestChanges';
    } else if (step.agentKind === QA_KIND) {
      // Roster QA verdict (#516, V2.af). QA emits
      // `output.verdict = 'tests_pass' | 'tests_fail'`; the ROSTER_GRAPH
      // edges route on these signals — tests_pass → deploy_dev,
      // tests_fail → pm (PM-loopback per D3 of #516). Defaults to
      // `tests_fail` if the verdict is missing so a malformed QA output
      // routes back to PM rather than silently advancing to deploy.
      const verdict = (step.output as { verdict?: string } | null)?.verdict;
      signal = verdict === 'tests_pass' ? 'tests_pass' : 'tests_fail';
    } else if (step.agentKind === PLANNER_KIND || step.agentKind === DISCOVERY_KIND) {
      // Discovery mode (#492 careful / #516 roster). The runner
      // persists `output.mode = 'discovery'` when there was no seed
      // task and the agent produced candidate directions instead of a
      // plan. Both graphs route on the `discovery` signal to terminate
      // the chain so downstream agents don't fan out against an empty
      // plan.
      const mode = (step.output as { mode?: string } | null)?.mode;
      if (mode === 'discovery') signal = 'discovery';
    }

    // Fan-in for multi-agent nodes (D1 of #516). When the completed
    // step belongs to a node that dispatches multiple parallel agents
    // (e.g. Implementation = BackendEngineer + FrontendEngineer), wait
    // for ALL members to terminate before resolving the outgoing edge.
    // Returning true here keeps the chain "in flight" without queuing
    // a successor — the next sibling's reply will re-enter here and
    // either re-wait or advance.
    const currentNode = graph.graph.nodes[step.graphNodeKey];
    if (!currentNode) return false;
    const currentAgents = getNodeAgents(currentNode);
    if (currentAgents.length > 1) {
      // Count terminal-state sibling steps on this node in this run.
      const siblingStatuses = await withTenant(organizationId, (tx) =>
        tx.agentStep.findMany({
          where: { workflowRunId, graphNodeKey: step.graphNodeKey },
          select: { status: true },
        }),
      );
      const terminal = siblingStatuses.filter((s) =>
        ['done', 'failed', 'cancelled'].includes(s.status),
      ).length;
      if (terminal < currentAgents.length) {
        // Waiting on siblings to land. Don't dispatch anything new,
        // but tell the caller the chain isn't done.
        return true;
      }
      // All terminal. Apply policy (D2).
      const failed = siblingStatuses.filter((s) =>
        ['failed', 'cancelled'].includes(s.status),
      ).length;
      const policy = currentNode.policy ?? 'strict';
      if (policy === 'strict' && failed > 0) {
        await this.deps.eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          type: 'STAGE_FAILED',
          actor: { kind: 'system' },
          payload: {
            stage: step.graphNodeKey,
            policy: 'strict',
            failed,
            total: currentAgents.length,
          },
        });
        this.deps.logger.info(
          { runId, workflowRunId, stage: step.graphNodeKey, failed, total: currentAgents.length },
          'strict stage failed — routing to human review without advancing',
        );
        return false;
      }
      // Lenient policy, or strict with no failures: advance.
    }

    // Specialist reviewers. After a reviewer approves, the workflow's
    // other Reviewer-kind agents (the ones not bound to a graph node)
    // review the same diff one at a time, in the order the workflow
    // lists them, before the graph's approve edge is followed. Each
    // one is dispatched like the graph's reviewer (same node key), so a
    // request_changes from any of them takes the reviewer → coder edge
    // below, under the same loop cap. A specialist whose `runWhen`
    // doesn't match the diff is skipped by the runner and replies as
    // an approval, which moves the chain on.
    if (step.agentKind === REVIEWER_KIND && signal === 'approve') {
      const wfr = await withTenant(organizationId, (tx) =>
        tx.workflowRun.findUnique({ where: { id: workflowRunId }, select: { workflowId: true } }),
      );
      const graphRefs = Object.values(graph.graph.nodes).flatMap((n) => getNodeAgents(n));
      const specialists = wfr ? specialistReviewerRefs(cfg, wfr.workflowId, graphRefs) : [];
      const currentRef = (step.input as { agentRef?: string } | null)?.agentRef ?? '';
      const nextReviewer = nextSpecialistReviewer(specialists, currentRef);
      if (nextReviewer) {
        await this.dispatchAgentStep(organizationId, projectId, runId, workflowRunId, nextReviewer, cfg, {
          graphNodeKey: step.graphNodeKey,
        });
        return true;
      }
    }

    const nextKey = findNextGraphNode(graph, step.graphNodeKey, signal);
    if (nextKey === null || nextKey === GRAPH_END) return false;

    const node = graph.graph.nodes[nextKey];
    if (!node) {
      this.deps.logger.warn(
        { runId, stepId, nextKey },
        'graph dispatch: next node not in graph.nodes — falling back to workflow advance',
      );
      return false;
    }

    // Loop-back guard (#349 careful, #520 roster). When a verdict-step
    // routes back to a work-step, count completed work-step rounds in
    // this workflow run. The cap is env-set (REVIEW_LOOP_CAP, default
    // 3) — one initial work pass + up to two retries.
    //
    // Two loop shapes share the cap:
    //   * careful: Reviewer → Coder (count coder rounds)
    //   * roster:  QA → PM (count PM rounds — PM revises the spec,
    //              engineers re-implement against the new spec)
    const nextAgents = getNodeAgents(node);
    const nextAgentDef = agentDefinitionFor(cfg, nextAgents[0] ?? '');
    const nextKind = nextAgentDef?.kind;
    const isCarefulLoop = step.agentKind === REVIEWER_KIND && nextKind === CODER_KIND;
    const isRosterLoop = step.agentKind === QA_KIND && nextKind === PM_KIND;
    if (isCarefulLoop || isRosterLoop) {
      const countedKind = isCarefulLoop ? CODER_KIND : PM_KIND;
      const rounds = await withTenant(organizationId, (tx) =>
        tx.agentStep.count({
          where: {
            workflowRunId,
            agentKind: countedKind,
            status: { in: ['done', 'failed', 'cancelled'] },
          },
        }),
      );
      const cap = Number(process.env.REVIEW_LOOP_CAP ?? 3);
      if (rounds >= cap) {
        const output = step.output as
          | {
              verdict?: string;
              reasoning?: string;
              requestedChanges?: string[];
              summary?: string;
              failureExcerpts?: string[];
            }
          | null;
        await this.deps.eventlog.emit({
          organizationId,
          projectId,
          dailyRunId: runId,
          workflowRunId,
          agentStepId: stepId,
          type: 'REVIEW_LOOP_EXHAUSTED',
          actor: { kind: 'system' },
          payload: isCarefulLoop
            ? {
                kind: 'careful',
                coderRounds: rounds,
                cap,
                lastReviewerReasoning: output?.reasoning ?? null,
                lastReviewerRequestedChanges: output?.requestedChanges ?? [],
              }
            : {
                kind: 'roster',
                pmRounds: rounds,
                cap,
                lastQaSummary: output?.summary ?? null,
                lastQaFailureExcerpts: output?.failureExcerpts ?? [],
              },
        });
        this.deps.logger.info(
          { runId, workflowRunId, loop: isCarefulLoop ? 'careful' : 'roster', rounds, cap },
          'loop exhausted: routing changeset to human review without further retries',
        );
        return false;
      }
    }

    // Dispatch every agent in the next node. Single-agent nodes
    // produce one job; multi-agent nodes (Implementation, Observation
    // in ROSTER_GRAPH) fan out one job per declared agent and the
    // fan-in above gates the advance until all members terminate.
    for (const ref of nextAgents) {
      await this.dispatchAgentStep(
        organizationId,
        projectId,
        runId,
        workflowRunId,
        ref,
        cfg,
        { graphNodeKey: nextKey },
      );
    }
    return true;
  }

  /**
   * Careful-profile entry: pick the graph's entry node and queue the
   * first step. Records `graphNodeKey` on the agent_step so
   * `onStepReply` can find the next node when the step completes.
   * Fails the workflow cleanly when the entry node is ambiguous or
   * its agent can't be resolved — neither should happen on a project
   * created through the normal settings UI (the validator catches both
   * at save time), but a hand-edited DB row could land here.
   *
   * Multi-agent entry nodes (#516, V2.af) fan out a job per declared
   * `agents` member — currently ROSTER_GRAPH's entry is single-agent
   * (`discovery`) but the loop here keeps the dispatcher correct if a
   * future custom graph declares a multi-agent entry.
   */
  private async dispatchGraphEntry(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
    cfg: MergecrewConfig,
    graph: GraphDefinition,
    entryOverride?: string,
  ) {
    const entry = entryOverride ?? findGraphEntryNode(graph);
    if (!entry) {
      this.deps.logger.warn(
        { runId, workflowRunId },
        'careful dispatch: graph has no unique entry node — failing workflow',
      );
      await this.completeWorkflow(organizationId, projectId, runId, workflowRunId, 'careful-no-entry');
      return;
    }
    const node = graph.graph.nodes[entry]!;
    for (const ref of getNodeAgents(node)) {
      await this.dispatchAgentStep(
        organizationId,
        projectId,
        runId,
        workflowRunId,
        ref,
        cfg,
        { graphNodeKey: entry },
      );
    }
  }

  private async dispatchAgentStep(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
    agentRef: string,
    cfg: MergecrewConfig,
    opts?: { graphNodeKey?: string },
  ) {
    // `agentDefinitionFor` covers the careful-profile stock agents and
    // the default roster's built-in refs, so a lifecycle doesn't have
    // to copy their definitions into its `mergecrew.yaml`. A ref that is
    // neither defined nor built in is skipped with a warning.
    const agentDef = agentDefinitionFor(cfg, agentRef);
    if (!agentDef) {
      this.deps.logger.warn({ agentRef }, 'unknown agent ref');
      return;
    }

    // V1.3 cancellation: if the run was cancelled between scheduling and
    // dispatch, don't queue another step. The runner double-checks this
    // too, so a step that races the cancel still fails closed.
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { status: true } }),
    );
    if (run?.status === 'cancelled') {
      this.deps.logger.info(
        { runId, agentRef },
        'dispatch: skipping step — run is cancelled',
      );
      return;
    }
    if (run?.status === 'paused_gate' || run?.status === 'paused_rate_limit') {
      // A different step in the same run is paused on a gate or rate-limit.
      // Don't pile new steps onto an already-paused run; the resume path
      // re-dispatches what's needed.
      this.deps.logger.info(
        { runId, agentRef, status: run.status },
        'dispatch: skipping step — run is paused',
      );
      return;
    }

    // Per-org concurrency cap (V1.3, #9). If the org has more in-flight
    // (pending or running) steps than its cap, defer this dispatch by
    // re-queueing it with a delay. The same job re-enters here after the
    // delay and re-checks. We don't create the agent_steps row yet so the
    // count it's compared against stays accurate while the deferral chain
    // resolves.
    const org = await withTenant(organizationId, (tx) =>
      tx.organization.findUnique({
        where: { id: organizationId },
        select: { orgConcurrencyCap: true },
      }),
    );
    // Untrusted orgs can't opt out: their stored 0 ("unlimited") or a
    // value above ORG_CONCURRENCY_CAP_MAX becomes the ceiling.
    const cap = effectiveOrgConcurrencyCap(org?.orgConcurrencyCap ?? 0, organizationId);
    if (cap > 0) {
      const inflight = await withTenant(organizationId, (tx) =>
        tx.agentStep.count({
          where: { organizationId, status: { in: ['pending', 'running'] } },
        }),
      );
      if (inflight >= cap) {
        const delayMs = Number(process.env.ORG_CAP_DEFERRAL_MS ?? 5_000);
        this.deps.logger.info(
          { organizationId, projectId, agentRef, inflight, cap, delayMs },
          'org-cap: deferring step dispatch — org at concurrency cap',
        );
        await this.orgCapWaitQueue.add(
          'agent-step',
          {
            organizationId,
            projectId,
            runId,
            workflowRunId,
            agentRef,
            ...(opts?.graphNodeKey ? { graphNodeKey: opts.graphNodeKey } : {}),
          },
          { delay: delayMs, removeOnComplete: 1000, removeOnFail: 1000 },
        );
        return;
      }
    }

    const step = await withTenant(organizationId, (tx) =>
      tx.agentStep.create({
        data: {
          organizationId,
          workflowRunId,
          agentKind: agentDef.kind,
          agentInstanceId: stableUuid(`${projectId}:${agentRef}`),
          status: 'pending',
          input: { agentRef, workflowRunId },
          ...(opts?.graphNodeKey ? { graphNodeKey: opts.graphNodeKey } : {}),
        },
      }),
    );
    await this.enqueueRunnerStep({
      organizationId,
      projectId,
      runId,
      workflowRunId,
      stepId: step.id,
      agentRef,
    });
  }

  /**
   * Waker for org-cap deferred dispatches (V1.3, #9). Re-enters the
   * dispatch path with the same params; if the org still exceeds its cap
   * the job is re-deferred by `dispatchAgentStep`.
   */
  async handleOrgCapWait(data: {
    organizationId: string;
    projectId: string;
    runId: string;
    workflowRunId: string;
    agentRef: string;
    /** The graph node the deferred step belongs to, so the chain still routes. */
    graphNodeKey?: string;
  }): Promise<void> {
    const lc = await withTenant(data.organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId: data.projectId }, orderBy: { version: 'desc' } }),
    );
    const cfg = (lc?.parsed ?? {}) as MergecrewConfig;
    await this.dispatchAgentStep(
      data.organizationId,
      data.projectId,
      data.runId,
      data.workflowRunId,
      data.agentRef,
      cfg,
      data.graphNodeKey ? { graphNodeKey: data.graphNodeKey } : undefined,
    );
  }

  // ─── 3. Step reply (sent by runner) ─────────────────────────────────────

  async onStepReply(data: {
    organizationId: string;
    projectId: string;
    runId: string;
    workflowRunId: string;
    stepId: string;
    /**
     * The dispatch the reply belongs to (the runner echoes its job). A
     * reply from a dispatch that is no longer the step's current one is
     * ignored: the step has been dispatched again and the new runner
     * owns it. See `dispatchGeneration` for jobs without the field.
     */
    credentialGeneration?: number;
    stepCredential?: string;
    outcome:
      | { kind: 'completed'; output?: unknown; toolCallsMade?: number; totalTokens?: number }
      | { kind: 'failed'; reason: string }
      | { kind: 'rate_limited'; retryAfterMs: number; providerKind?: string }
      | { kind: 'gated_reject'; reason: string }
      | { kind: 'gate_pending'; approvalId: string; reason?: string }
      | { kind: 'cancelled' }
      | { kind: 'budget_exhausted'; reason?: string };
  }): Promise<void> {
    const { organizationId, projectId, runId, workflowRunId, stepId } = data;
    let { outcome } = data;
    // Every step write below is conditional on this dispatch still being
    // the step's current one; a stale reply changes nothing.
    const dispatch: StepDispatch = { stepId, generation: dispatchGeneration(data) };
    const stale = () => {
      this.deps.logger.warn(
        { organizationId, runId, stepId, generation: dispatch.generation, outcome: outcome.kind },
        'step reply ignored: the step was dispatched again since',
      );
    };
    if (outcome.kind === 'gate_pending') {
      // Runner persisted an ApprovalRequest + RunPause(kind='gate') already.
      // We just transition the run + step into paused_gate and stop here —
      // we explicitly do NOT advance the workflow. resumeGate re-dispatches
      // this step once a human approves.
      const current = await withTenant(organizationId, async (tx) => {
        if (!(await updateStepIfCurrent(tx, dispatch, { status: 'paused_gate' }))) return false;
        await tx.dailyRun.update({ where: { id: runId }, data: { status: 'paused_gate' } });
        return true;
      });
      if (!current) return stale();
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        type: 'RUN_PAUSED_GATE',
        actor: { kind: 'system' },
        payload: { approvalId: outcome.approvalId, reason: outcome.reason },
      });
      return;
    }
    if (outcome.kind === 'rate_limited') {
      // A step that keeps getting rate-limited with no model call going
      // through fails instead of pausing forever (handled as `failed` below).
      const pauses = await withTenant(organizationId, (tx) =>
        consecutiveRateLimitPauses(tx, stepId),
      );
      if (pauses >= MAX_CONSECUTIVE_RATE_LIMIT_PAUSES) {
        outcome = { kind: 'failed', reason: rateLimitRetriesExhaustedReason(pauses) };
      }
    }
    if (outcome.kind === 'rate_limited') {
      // The jittered wake time is both the pause's `wakeAt` and the wake
      // job's delay.
      const wake = rateLimitWake(outcome.retryAfterMs);
      const current = await withTenant(organizationId, async (tx) => {
        if (!(await lockStepIfCurrent(tx, dispatch))) return false;
        await tx.runPause.create({
          data: {
            organizationId,
            dailyRunId: runId,
            stepId,
            kind: 'rate_limit',
            wakeAt: wake.wakeAt,
          },
        });
        await tx.dailyRun.update({ where: { id: runId }, data: { status: 'paused_rate_limit' } });
        return true;
      });
      if (!current) return stale();
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        agentStepId: stepId,
        type: 'RUN_PAUSED_RATE_LIMIT',
        actor: { kind: 'system' },
        payload: outcome,
      });
      // Schedule a wake-up.
      await this.wake.add(
        'wake',
        { runId, stepId, organizationId, projectId, workflowRunId },
        { delay: wake.delayMs, removeOnComplete: 1000 },
      );
      return;
    }
    if (outcome.kind === 'completed') {
      // The runner persists structured output for verdict / plan / spec
      // steps before returning; `outcome.output` is only the loop's raw
      // text and must not overwrite it, or routing (`output.verdict`) and
      // the next agent's input (`planMarkdown`, `spec`) are lost.
      const current = await withTenant(organizationId, async (tx) => {
        if (!(await lockStepIfCurrent(tx, dispatch))) return false;
        const existing = await tx.agentStep.findUnique({ where: { id: stepId }, select: { output: true } });
        return updateStepIfCurrent(tx, dispatch, {
          status: 'done',
          finishedAt: new Date(),
          ...(existing?.output == null ? { output: (outcome.output ?? null) as any } : {}),
        });
      });
      if (!current) return stale();
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        agentStepId: stepId,
        type: 'AGENT_STEP_COMPLETED',
        actor: { kind: 'system' },
        payload: { totalTokens: outcome.totalTokens },
      });
      // Graph-driven dispatch (#348): if the completed step belongs to
      // a graph chain, queue the next node before deciding whether the
      // workflow is done. `dispatchGraphNext` returns true when it
      // queued another step — in that case we skip `maybeAdvanceWorkflow`
      // because the workflow still has work in flight.
      const dispatched = await this.dispatchGraphNext(
        organizationId,
        projectId,
        runId,
        workflowRunId,
        stepId,
      );
      if (!dispatched) {
        await this.maybeAdvanceWorkflow(organizationId, projectId, runId, workflowRunId);
      }
      return;
    }
    if (outcome.kind === 'gated_reject') {
      const current = await withTenant(organizationId, (tx) =>
        updateStepIfCurrent(tx, dispatch, {
          status: 'failed',
          failureReason: outcome.reason,
          finishedAt: new Date(),
        }),
      );
      if (!current) return stale();
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        agentStepId: stepId,
        type: 'AGENT_STEP_FAILED',
        actor: { kind: 'system' },
        payload: { reason: outcome.reason },
      });
      await this.maybeAdvanceWorkflow(organizationId, projectId, runId, workflowRunId);
      return;
    }
    if (
      outcome.kind === 'budget_exhausted' &&
      ((outcome.reason ?? '').startsWith(RUN_BUDGET_EXHAUSTED) ||
        (outcome.reason ?? '').startsWith(ORG_SPEND_LIMIT_REACHED))
    ) {
      // The whole run hit a cap: its own (budget profile / Run now cap)
      // or the org's monthly spend limit (#888). Stop here instead of
      // advancing: the runner already persisted the transcript and
      // closed any PR the run opened.
      const kind = outcome.reason!.startsWith(ORG_SPEND_LIMIT_REACHED) ? ORG_SPEND_LIMIT_REACHED : RUN_BUDGET_EXHAUSTED;
      const current = await this.failRunForBudget(
        organizationId,
        projectId,
        runId,
        workflowRunId,
        dispatch,
        outcome.reason!,
        kind,
      );
      if (!current) return stale();
      return;
    }
    if (outcome.kind === 'failed' || outcome.kind === 'budget_exhausted' || outcome.kind === 'cancelled') {
      const current = await withTenant(organizationId, (tx) =>
        updateStepIfCurrent(tx, dispatch, {
          status: outcome.kind === 'cancelled' ? 'cancelled' : 'failed',
          failureReason: (outcome as any).reason ?? outcome.kind,
          finishedAt: new Date(),
        }),
      );
      if (!current) return stale();
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        agentStepId: stepId,
        type: 'AGENT_STEP_FAILED',
        actor: { kind: 'system' },
        payload: { reason: (outcome as any).reason ?? outcome.kind },
      });
      await this.maybeAdvanceWorkflow(organizationId, projectId, runId, workflowRunId);
      return;
    }
  }

  // ─── Branch updates ─────────────────────────────────────────────────────

  /**
   * Start a branch update run for an open pull request that conflicts
   * with its base (picked by the auto-merge pass, branch-update.ts). A
   * run of its own, with no task: its Coder merges the base into the PR
   * branch and pushes only when the checks pass; then the reviewers of
   * the PR's workflow review the new head. Not started while runs are
   * paused, the org reached its spend limit, or another update of the
   * same changeset is going. Returns the run id, or null.
   */
  async startBranchUpdate(req: StartBranchUpdate): Promise<string | null> {
    const { organizationId, projectId } = req;
    const log = this.deps.logger;
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findUnique({
        where: { id: projectId },
        select: {
          graphProfile: true,
          graphYaml: true,
          runsPausedAt: true,
          organization: { select: { runsPausedAt: true } },
        },
      }),
    );
    if (!project || project.runsPausedAt || project.organization.runsPausedAt) return null;
    const spendLimit = await withTenant(organizationId, (tx) =>
      orgSpendLimitStatus(tx, organizationId),
    );
    if (spendLimit.reached) {
      log.info(
        { projectId, prNumber: req.prNumber },
        'branch update: not started, org spend limit reached',
      );
      return null;
    }
    const lc = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
    );
    if (!lc) return null;
    const cfg = lc.parsed as MergecrewConfig;
    const going = await withTenant(organizationId, (tx) =>
      tx.dailyRun.count({
        where: {
          projectId,
          status: { in: ['pending', 'running', 'paused_rate_limit', 'paused_gate'] },
          metadata: { path: ['branchUpdate', 'changesetId'], equals: req.changesetId },
        },
      }),
    );
    if (going > 0) return null;
    const source = req.sourceWorkflowRunId
      ? await withTenant(organizationId, (tx) =>
          tx.workflowRun.findUnique({
            where: { id: req.sourceWorkflowRunId! },
            select: { workflowId: true },
          }),
        )
      : null;
    const workflows = cfg.lifecycle?.workflows ?? [];
    const workflowId =
      source && workflows.some((w) => w.id === source.workflowId)
        ? source.workflowId
        : workflows[0]?.id;
    if (!workflowId) return null;
    const graph = this.resolveProjectGraph(project, cfg, { runId: '', workflowRunId: '' });
    const { coder } = this.branchUpdateAgents(cfg, graph, workflowId);

    const now = new Date();
    const branchUpdate = {
      changesetId: req.changesetId,
      sourceRunId: req.sourceRunId,
      prNumber: req.prNumber,
      prUrl: req.prUrl,
      branch: req.branch,
      baseBranch: req.baseBranch,
      previousHeadSha: req.previousHeadSha,
      workflowId,
      attempt: req.attempt,
      why: req.why,
      baseSha: req.baseSha ?? null,
      ...(req.failingChecks?.length ? { failingChecks: req.failingChecks } : {}),
    };
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.create({
        data: {
          organizationId,
          projectId,
          lifecycleId: lc.id,
          scheduledAt: now,
          startedAt: now,
          status: 'running',
          metadata: { manual: false, dryRun: false, branchUpdate } as any,
          taskTitle: `Update pull request #${req.prNumber} with ${req.baseBranch}`,
          taskGoal:
            req.why === 'behind_failing'
              ? `Merge ${req.baseBranch} into ${req.branch}, fix what the base change broke in CI, run the checks and push when they pass.`
              : `Merge ${req.baseBranch} into ${req.branch}, resolve the conflicts, run the checks and push when they pass.`,
        },
      }),
    );
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: run.id,
      type: 'RUN_STARTED',
      actor: { kind: 'system' },
      payload: {
        manual: false,
        lifecycleVersion: lc.version,
        branchUpdate: { changesetId: req.changesetId, prNumber: req.prNumber },
      },
    });
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: run.id,
      changesetId: req.changesetId,
      type: 'BRANCH_UPDATE_STARTED',
      actor: { kind: 'system' },
      payload: {
        prNumber: req.prNumber,
        prUrl: req.prUrl,
        branch: req.branch,
        baseBranch: req.baseBranch,
        previousHeadSha: req.previousHeadSha,
        attempt: req.attempt,
        why: req.why,
        ...(req.baseSha ? { baseSha: req.baseSha } : {}),
      },
    });
    const wfr = await withTenant(organizationId, (tx) =>
      tx.workflowRun.create({
        data: { organizationId, dailyRunId: run.id, workflowId, status: 'running', startedAt: now },
      }),
    );
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: run.id,
      workflowRunId: wfr.id,
      type: 'WORKFLOW_STARTED',
      actor: { kind: 'system' },
      payload: { workflowId, branchUpdate: true },
    });
    await this.dispatchAgentStep(organizationId, projectId, run.id, wfr.id, coder, cfg, {
      graphNodeKey: BRANCH_UPDATE_NODE,
    });
    return run.id;
  }

  /**
   * The agents of a branch update: the project's Coder (the graph's, else
   * the workflow's, else the stock one) and the reviewers that review a
   * normal round of the workflow, in order.
   */
  private branchUpdateAgents(
    cfg: MergecrewConfig,
    graph: GraphDefinition | null,
    workflowId: string,
  ): { coder: string; reviewers: string[] } {
    const kindOf = (ref: string) => agentDefinitionFor(cfg, ref)?.kind;
    const graphRefs = graph
      ? Object.values(graph.graph.nodes).flatMap((n) => getNodeAgents(n))
      : [];
    const workflowRefs = cfg.lifecycle?.workflows?.find((w) => w.id === workflowId)?.agents ?? [];
    const coder = [...graphRefs, ...workflowRefs].find((r) => kindOf(r) === CODER_KIND) ?? 'coder';
    const reviewers = branchUpdateReviewChain({
      workflowReviewers: workflowReviewerRefs(cfg, workflowId),
      graphReviewers: graphRefs.filter((r) => kindOf(r) === REVIEWER_KIND),
      fallback: 'reviewer',
    });
    return { coder, reviewers };
  }

  /**
   * Next step of a branch update run (nextBranchUpdateStep): a pushed
   * update goes to the reviewers one by one; changes requested loop back
   * to the Coder under REVIEW_LOOP_CAP. When the run ends here, why is
   * saved on the run for endBranchUpdate. Returns true when a step was
   * queued.
   */
  private async dispatchBranchUpdateNext(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
    stepId: string,
    step: { agentKind: string; input: unknown; output: unknown },
  ): Promise<boolean> {
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } }),
    );
    const req = branchUpdateOf(run?.metadata);
    if (!req) return false;
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findUnique({
        where: { id: projectId },
        select: { graphProfile: true, graphYaml: true },
      }),
    );
    const lc = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
    );
    const cfg = (lc?.parsed ?? {}) as MergecrewConfig;
    const graph = this.resolveProjectGraph(project, cfg, { runId, workflowRunId });
    const workflowId = req.workflowId ?? cfg.lifecycle?.workflows?.[0]?.id ?? '';
    const { coder, reviewers } = this.branchUpdateAgents(cfg, graph, workflowId);
    const coderRounds = await withTenant(organizationId, (tx) =>
      tx.agentStep.count({
        where: {
          workflowRunId,
          agentKind: CODER_KIND,
          status: { in: ['done', 'failed', 'cancelled'] },
        },
      }),
    );
    const next = nextBranchUpdateStep({
      step: {
        kind: step.agentKind,
        ref: (step.input as { agentRef?: string } | null)?.agentRef ?? '',
        output: step.output,
      },
      coderRef: coder,
      chain: reviewers,
      coderRounds,
      loopCap: Number(process.env.REVIEW_LOOP_CAP ?? 3),
    });
    if (next.kind === 'dispatch') {
      await this.dispatchAgentStep(organizationId, projectId, runId, workflowRunId, next.ref, cfg, {
        graphNodeKey: BRANCH_UPDATE_NODE,
      });
      return true;
    }
    if (next.reason === 'plan_gap') {
      const text = branchUpdateResultOf(step.output)?.text ?? planGapText(step.output) ?? '';
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        workflowRunId,
        agentStepId: stepId,
        changesetId: req.changesetId,
        type: 'PLAN_GAP_REPORTED',
        actor: { kind: 'system' },
        payload: {
          agentKind: step.agentKind,
          text: text.slice(0, PLAN_GAP_EVENT_TEXT_MAX),
          branchUpdate: true,
        },
      });
    }
    const meta = (run?.metadata ?? {}) as Record<string, unknown>;
    await withTenant(organizationId, (tx) =>
      tx.dailyRun.update({
        where: { id: runId },
        data: {
          metadata: {
            ...meta,
            branchUpdate: {
              ...(meta.branchUpdate as Record<string, unknown>),
              endReason: next.reason,
            },
          } as any,
        },
      }),
    );
    return false;
  }

  /**
   * A branch update run ended: work out how (pushed, approved, or why it
   * gave up), save it on the run, emit BRANCH_UPDATE_GAVE_UP when it
   * didn't reach an approved head, and hand the PR back to its owner on
   * its issue when mergecrew stops retrying it (branchUpdateHandsBack).
   * Runs once per run.
   */
  private async endBranchUpdate(
    organizationId: string,
    projectId: string,
    runId: string,
    status: string,
  ): Promise<void> {
    try {
      const run = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } }),
      );
      const req = branchUpdateOf(run?.metadata);
      if (!req || branchUpdateOutcomeOf(run?.metadata)) return;
      const meta = (run?.metadata ?? {}) as Record<string, unknown>;
      const stored = meta.branchUpdate as Record<string, unknown>;
      const endReason =
        'endReason' in stored
          ? ((stored.endReason as BranchUpdateGaveUpReason | null) ?? null)
          : undefined;
      const coderSteps = await withTenant(organizationId, (tx) =>
        tx.agentStep.findMany({
          where: { workflowRun: { dailyRunId: runId }, agentKind: CODER_KIND },
          orderBy: { finishedAt: 'asc' },
          select: { output: true },
        }),
      );
      const results = coderSteps
        .map((s) => branchUpdateResultOf(s.output))
        .filter((r): r is NonNullable<typeof r> => r !== null);
      const pushedResults = results.filter((r) => r.pushed);
      const pushed = pushedResults.length > 0;
      const last = results[results.length - 1];
      const reason: BranchUpdateGaveUpReason | null =
        status !== 'done'
          ? (endReason ?? 'step_failed')
          : endReason !== undefined
            ? endReason
            : pushed
              ? null
              : (last?.reason ?? 'nothing_to_push');
      const attemptsOnHead = await withTenant(organizationId, (tx) =>
        tx.dailyRun.count({
          where: {
            projectId,
            AND: [
              { metadata: { path: ['branchUpdate', 'changesetId'], equals: req.changesetId } },
              {
                metadata: {
                  path: ['branchUpdate', 'previousHeadSha'],
                  equals: req.previousHeadSha,
                },
              },
            ],
          },
        }),
      );
      const handedBack = branchUpdateHandsBack(
        reason,
        attemptsOnHead,
        BRANCH_UPDATE_MAX_ATTEMPTS,
        req.why,
      );
      const outcome = {
        pushed,
        headSha: pushedResults[pushedResults.length - 1]?.headSha ?? null,
        gaveUpReason: reason,
        handedBack,
      };
      await withTenant(organizationId, (tx) =>
        tx.dailyRun.update({
          where: { id: runId },
          data: { metadata: { ...meta, branchUpdate: { ...stored, outcome } } as any },
        }),
      );
      if (!reason) return;
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        changesetId: req.changesetId,
        type: 'BRANCH_UPDATE_GAVE_UP',
        actor: { kind: 'system' },
        payload: {
          prNumber: req.prNumber,
          reason,
          pushed,
          attempt: req.attempt,
          attemptsOnHead,
          maxAttempts: BRANCH_UPDATE_MAX_ATTEMPTS,
          handedBack,
          why: req.why,
        },
      });
      this.deps.logger.info(
        { runId, prNumber: req.prNumber, reason, attemptsOnHead, handedBack },
        'branch update: gave up',
      );
      if (!handedBack) return;
      await handBackBranchUpdate(
        {
          organizationId,
          projectId,
          sourceRunId: req.sourceRunId,
          updateRunId: runId,
          prNumber: req.prNumber,
          baseBranch: req.baseBranch,
          why: req.why,
          reason,
          attempts: attemptsOnHead,
          text: reason === 'plan_gap' ? (last?.text ?? null) : null,
        },
        { logger: this.deps.logger },
      );
    } catch (err) {
      this.deps.logger.warn(
        { runId, err: (err as Error)?.message ?? err },
        'branch update: could not record how it ended',
      );
    }
  }

  // ─── 4. Workflow advance ────────────────────────────────────────────────

  private async maybeAdvanceWorkflow(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
  ) {
    // A workflow advances only when every step has reached a terminal
    // state (done/failed/cancelled). Steps paused on a gate or rate-limit
    // are still in flight — counting them as "remaining" keeps the
    // workflow from advancing past a step a human still needs to approve.
    const steps = await withTenant(organizationId, (tx) =>
      tx.agentStep.findMany({
        where: { workflowRunId },
        select: { id: true, status: true, failureReason: true, graphNodeKey: true },
      }),
    );
    if (steps.some((s) => !TERMINAL_STATUSES.includes(s.status))) return;

    const wfr = await withTenant(organizationId, (tx) =>
      tx.workflowRun.findUnique({ where: { id: workflowRunId } }),
    );
    if (!wfr) return;

    const lc = await withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
    );
    const cfg = (lc?.parsed ?? {}) as MergecrewConfig;
    const lenient = await this.lenientNodeKeys(organizationId, projectId, cfg, runId, workflowRunId);
    const outcome = workflowOutcome(steps, lenient);

    // Conditional flip: two sibling steps replying at the same time can
    // both see "nothing remaining"; only the one that moves the workflow
    // out of `running` goes on to start the next workflow / end the run.
    const flipped = await withTenant(organizationId, (tx) =>
      tx.workflowRun.updateMany({
        where: { id: workflowRunId, status: { notIn: [...TERMINAL_STATUSES] } },
        data: { status: outcome.status, finishedAt: new Date() },
      }),
    );
    if (flipped.count === 0) return;
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      type: 'WORKFLOW_COMPLETED',
      actor: { kind: 'system' },
      payload: {
        workflowId: wfr.workflowId,
        status: outcome.status,
        ...(outcome.failedStep
          ? {
              failedStepId: outcome.failedStep.id ?? null,
              reason: outcome.failedStep.failureReason ?? outcome.status,
            }
          : {}),
      },
    });

    // A cancelled run doesn't start downstream workflows: the dispatcher
    // would skip every step and leave the new workflow run open forever.
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({ where: { id: runId }, select: { status: true, metadata: true } }),
    );
    const wf = cfg.lifecycle?.workflows?.find((w) => w.id === wfr.workflowId);
    const stop =
      run?.status === 'cancelled' ||
      // A branch update borrows its PR's workflow for the reviewers only.
      branchUpdateOf(run?.metadata) !== null ||
      outcome.status === 'cancelled' ||
      (await this.planOnlyPlanned(organizationId, runId)) ||
      (await this.wroteBacklog(organizationId, runId));
    const next = stop ? [] : (wf?.out ?? []);
    if (next.length === 0) {
      await this.finalizeRun(organizationId, projectId, runId);
      return;
    }
    for (const n of next) {
      await this.startWorkflow(organizationId, projectId, runId, n);
    }
  }

  /**
   * A run whose Planner / PM finished in backlog mode (it filed issues
   * instead of planning code): no further workflow starts, so lifecycles
   * without a graph end there too.
   */
  private async wroteBacklog(organizationId: string, runId: string): Promise<boolean> {
    const n = await withTenant(organizationId, (tx) =>
      tx.agentStep.count({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: { in: [...PLANNING_AGENT_KINDS] },
          status: 'done',
          output: { path: ['mode'], equals: BACKLOG_MODE },
        },
      }),
    );
    return n > 0;
  }

  /** A plan-only run whose planning agent finished: no further workflow starts. */
  private async planOnlyPlanned(organizationId: string, runId: string): Promise<boolean> {
    if (!(await this.isPlanOnly(organizationId, runId))) return false;
    const planned = await withTenant(organizationId, (tx) =>
      tx.agentStep.count({
        where: {
          workflowRun: { dailyRunId: runId },
          agentKind: { in: [...PLANNING_AGENT_KINDS] },
          status: 'done',
        },
      }),
    );
    return planned > 0;
  }

  /**
   * Graph nodes whose fan-in policy is `lenient`: a failed agent there
   * doesn't fail the run as long as another agent on the node finished.
   * Empty for fast/legacy projects, where every step is required.
   */
  private async lenientNodeKeys(
    organizationId: string,
    projectId: string,
    cfg: MergecrewConfig,
    runId: string,
    workflowRunId: string,
  ): Promise<Set<string>> {
    const project = await withTenant(organizationId, (tx) =>
      tx.project.findUnique({
        where: { id: projectId },
        select: { graphProfile: true, graphYaml: true },
      }),
    );
    const graph = this.resolveProjectGraph(project, cfg, { runId, workflowRunId });
    const out = new Set<string>();
    if (!graph) return out;
    for (const [key, node] of Object.entries(graph.graph.nodes)) {
      if (node.policy === 'lenient') out.add(key);
    }
    return out;
  }

  private async completeWorkflow(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
    reason: string,
  ) {
    await withTenant(organizationId, (tx) =>
      tx.workflowRun.update({
        where: { id: workflowRunId },
        data: { status: 'failed', finishedAt: new Date() },
      }),
    );
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      type: 'WORKFLOW_COMPLETED',
      actor: { kind: 'system' },
      payload: { reason, status: 'failed' },
    });
    // The workflow couldn't start any agent, so no step reply will come
    // to advance the run: end it here (unless a sibling workflow is
    // still going, in which case that one ends it).
    await this.finalizeRun(organizationId, projectId, runId, reason);
  }

  /**
   * End a run once every workflow run in it is terminal, with a status
   * worked out from those workflows (run-outcome.ts): `failed` if a
   * required step failed, `cancelled` if one was cancelled, `done` only
   * when everything succeeded. A run another path already ended
   * (cancel, whole-run budget, stuck-run watchdog) keeps its status —
   * the last step stopping afterwards must not turn it into `done`.
   * Emits RUN_COMPLETED / RUN_FAILED / RUN_CANCELLED to match, so the
   * Live page, alerts and outbound webhooks see the real outcome.
   */
  private async finalizeRun(
    organizationId: string,
    projectId: string,
    runId: string,
    fallbackReason?: string,
  ) {
    const run = await withTenant(organizationId, (tx) =>
      tx.dailyRun.findUnique({
        where: { id: runId },
        select: {
          status: true,
          metadata: true,
          workflowRuns: { select: { status: true } },
        },
      }),
    );
    if (!run) return;
    // A sibling workflow (another `out` branch) is still going; the last
    // one to finish ends the run.
    if (run.workflowRuns.some((w) => !TERMINAL_STATUSES.includes(w.status))) return;

    const alreadyEnded = TERMINAL_STATUSES.includes(run.status);
    if (!alreadyEnded) {
      const status = runOutcome(run.status, run.workflowRuns.map((w) => w.status));
      let failure: { stepId: string | null; reason: string } | null = null;
      if (status === 'failed') {
        const step = await withTenant(organizationId, (tx) =>
          tx.agentStep.findFirst({
            where: { status: 'failed', workflowRun: { dailyRunId: runId, status: 'failed' } },
            orderBy: { finishedAt: 'asc' },
            select: { id: true, failureReason: true },
          }),
        );
        failure = {
          stepId: step?.id ?? null,
          reason: step?.failureReason ?? fallbackReason ?? 'step_failed',
        };
      }
      const metadata = (run.metadata ?? {}) as Record<string, unknown>;
      // Conditional on the run still being open, so two leaf workflows
      // finishing together end the run (and emit its event) once.
      const flipped = await withTenant(organizationId, (tx) =>
        tx.dailyRun.updateMany({
          where: { id: runId, status: { notIn: ['done', 'failed', 'cancelled'] } },
          data: {
            status,
            finishedAt: new Date(),
            ...(failure
              ? {
                  metadata: {
                    ...metadata,
                    failureReason: failure.reason,
                    ...(failure.stepId ? { failedStepId: failure.stepId } : {}),
                  } as any,
                }
              : {}),
          },
        }),
      );
      if (flipped.count === 0) return;
      await this.deps.eventlog.emit({
        organizationId,
        projectId,
        dailyRunId: runId,
        ...(failure?.stepId ? { agentStepId: failure.stepId } : {}),
        type: status === 'done' ? 'RUN_COMPLETED' : status === 'failed' ? 'RUN_FAILED' : 'RUN_CANCELLED',
        actor: { kind: 'system' },
        payload: failure ? { reason: failure.reason } : {},
      });
      void telemetry.emit(organizationId, 'run.completed', { status });
    }
    if (branchUpdateOf(run.metadata)) {
      const ended = await withTenant(organizationId, (tx) =>
        tx.dailyRun.findUnique({ where: { id: runId }, select: { status: true } }),
      );
      await this.endBranchUpdate(organizationId, projectId, runId, ended?.status ?? run.status);
    }
    // Run-terminal workspace cleanup. The runner's `runner.workspace-cleanup`
    // worker rms /<workspaceRoot>/<runId>/ best-effort. For a run the
    // cancel path already ended this is a second, later enqueue: its
    // last step has only just stopped using the workspace.
    await this.workspaceCleanupQueue
      .add('cleanup', { runId }, { removeOnComplete: 1000, removeOnFail: 1000 })
      .catch((err) =>
        this.deps.logger.warn(
          { runId, err: err?.message ?? err },
          'workspace-cleanup: enqueue failed; workspace will leak until next sweep',
        ),
      );
    await this.afterRunEnded(organizationId, projectId, runId);
  }

  /**
   * Whole-run budget cap reached (budget profiles, Run now cap) or the
   * org's monthly spend limit (`kind`). Marks the step,
   * its workflow run and the daily run failed with the reason, emits
   * RUN_FAILED, and queues the usual run-terminal workspace cleanup.
   * The run never reaches `maybeAdvanceWorkflow`, so no further agent
   * is dispatched.
   */
  private async failRunForBudget(
    organizationId: string,
    projectId: string,
    runId: string,
    workflowRunId: string,
    dispatch: StepDispatch,
    reason: string,
    kind: typeof RUN_BUDGET_EXHAUSTED | typeof ORG_SPEND_LIMIT_REACHED = RUN_BUDGET_EXHAUSTED,
  ): Promise<boolean> {
    const { stepId } = dispatch;
    const now = new Date();
    // Only the step's current dispatch may stop the run.
    const current = await withTenant(organizationId, async (tx) => {
      if (
        !(await updateStepIfCurrent(tx, dispatch, {
          status: 'failed',
          failureReason: reason,
          finishedAt: now,
        }))
      ) {
        return false;
      }
      await tx.workflowRun.update({
        where: { id: workflowRunId },
        data: { status: 'failed', finishedAt: now },
      });
      const run = await tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } });
      const metadata = (run?.metadata ?? {}) as Record<string, unknown>;
      await tx.dailyRun.update({
        where: { id: runId },
        data: {
          status: 'failed',
          finishedAt: now,
          metadata: { ...metadata, failureReason: kind, failureDetail: reason } as any,
        },
      });
      return true;
    });
    if (!current) return false;
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      agentStepId: stepId,
      type: 'AGENT_STEP_FAILED',
      actor: { kind: 'system' },
      payload: { reason },
    });
    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      dailyRunId: runId,
      workflowRunId,
      type: 'RUN_FAILED',
      actor: { kind: 'system' },
      payload: { reason: kind, detail: reason },
    });
    this.deps.logger.info({ runId, stepId, reason }, 'run stopped: whole-run budget or org spend limit reached');
    await this.endBranchUpdate(organizationId, projectId, runId, 'failed');
    await this.workspaceCleanupQueue
      .add('cleanup', { runId }, { removeOnComplete: 1000, removeOnFail: 1000 })
      .catch((err) =>
        this.deps.logger.warn(
          { runId, err: err?.message ?? err },
          'workspace-cleanup: enqueue failed; workspace will leak until next sweep',
        ),
      );
    void telemetry.emit(organizationId, 'run.completed', { status: 'failed' });
    await this.afterRunEnded(organizationId, projectId, runId);
    return true;
  }

  // ─── 5. Resumes ─────────────────────────────────────────────────────────

  async resumeRateLimit(data: {
    organizationId: string;
    projectId: string;
    runId: string;
    stepId: string;
    workflowRunId: string;
  }): Promise<void> {
    await withTenant(data.organizationId, (tx) =>
      tx.runPause.updateMany({
        where: { dailyRunId: data.runId, stepId: data.stepId, resumedAt: null, kind: 'rate_limit' },
        data: { resumedAt: new Date() },
      }),
    );
    await withTenant(data.organizationId, (tx) =>
      tx.dailyRun.update({
        where: { id: data.runId },
        data: { status: 'running' },
      }),
    );
    await this.deps.eventlog.emit({
      organizationId: data.organizationId,
      projectId: data.projectId,
      dailyRunId: data.runId,
      agentStepId: data.stepId,
      type: 'RUN_RESUMED',
      actor: { kind: 'system' },
      payload: {},
    });
    // Re-dispatch the step with same input (idempotent for the runner).
    const step = await withTenant(data.organizationId, (tx) =>
      tx.agentStep.findUnique({ where: { id: data.stepId } }),
    );
    if (!step) return;
    const input = step.input as any;
    await this.enqueueRunnerStep({
      organizationId: data.organizationId,
      projectId: data.projectId,
      runId: data.runId,
      workflowRunId: data.workflowRunId,
      stepId: data.stepId,
      agentRef: input?.agentRef,
    });
  }

  async resumeGate(data: { approvalId: string; resolution: 'approve' | 'reject' | 'takeover' }): Promise<void> {
    // Look up the approval (system bypass — org is unknown until we read it)
    // then scope every subsequent write to that org via withTenant.
    const ar = await (await import('@mergecrew/db')).withSystem((tx) =>
      tx.approvalRequest.findUnique({ where: { id: data.approvalId } }),
    );
    if (!ar) return;

    // The RunPause row records exactly which run + step were waiting on
    // this approval. We scope by that, not by org-wide `status='paused_gate'`
    // — sibling runs paused on different gates must stay paused.
    const pause = await withTenant(ar.organizationId, (tx) =>
      tx.runPause.findFirst({
        where: { approvalRequestId: ar.id, kind: 'gate', resumedAt: null },
      }),
    );
    if (!pause) {
      this.deps.logger.info(
        { approvalId: ar.id, resolution: data.resolution },
        'resumeGate: no open RunPause for this approval — already resumed or never paused',
      );
      return;
    }

    await withTenant(ar.organizationId, (tx) =>
      tx.runPause.update({ where: { id: pause.id }, data: { resumedAt: new Date() } }),
    );

    // Only flip daily_run back to 'running' when no other gate or
    // rate-limit pause is still open for this run — otherwise we'd
    // un-pause a run that's still waiting on a sibling gate or wake.
    const stillPaused = await withTenant(ar.organizationId, (tx) =>
      tx.runPause.count({
        where: { dailyRunId: pause.dailyRunId, resumedAt: null },
      }),
    );

    if (data.resolution !== 'approve') {
      if (pause.stepId) {
        await withTenant(ar.organizationId, (tx) =>
          tx.agentStep.update({
            where: { id: pause.stepId! },
            data: {
              status: 'failed',
              failureReason: `gate_${data.resolution}`,
              finishedAt: new Date(),
            },
          }),
        );
      }
      if (stillPaused === 0) {
        await withTenant(ar.organizationId, (tx) =>
          tx.dailyRun.update({
            where: { id: pause.dailyRunId },
            data: { status: 'running' },
          }),
        );
      }
      await this.deps.eventlog.emit({
        organizationId: ar.organizationId,
        projectId: ar.projectId,
        dailyRunId: pause.dailyRunId,
        agentStepId: pause.stepId ?? null,
        type: 'RUN_RESUMED',
        actor: { kind: 'system' },
        payload: { resolution: data.resolution },
      });
      if (pause.stepId) {
        await this.maybeAdvanceWorkflow(ar.organizationId, ar.projectId, pause.dailyRunId, ar.workflowRunId);
      }
      return;
    }

    // Approve: re-dispatch the same step. The runner is idempotent on
    // agent_steps.id so a re-run from the top is safe; the step's `input`
    // carries the original agentRef.
    if (stillPaused === 0) {
      await withTenant(ar.organizationId, (tx) =>
        tx.dailyRun.update({
          where: { id: pause.dailyRunId },
          data: { status: 'running' },
        }),
      );
    }
    await this.deps.eventlog.emit({
      organizationId: ar.organizationId,
      projectId: ar.projectId,
      dailyRunId: pause.dailyRunId,
      agentStepId: pause.stepId ?? null,
      type: 'RUN_RESUMED',
      actor: { kind: 'system' },
      payload: { resolution: 'approve' },
    });

    if (!pause.stepId) return;
    const step = await withTenant(ar.organizationId, (tx) =>
      tx.agentStep.findUnique({ where: { id: pause.stepId! } }),
    );
    if (!step) return;
    await withTenant(ar.organizationId, (tx) =>
      tx.agentStep.update({
        where: { id: step.id },
        data: { status: 'pending' },
      }),
    );
    const input = step.input as any;
    await this.enqueueRunnerStep({
      organizationId: ar.organizationId,
      projectId: ar.projectId,
      runId: pause.dailyRunId,
      workflowRunId: ar.workflowRunId,
      stepId: step.id,
      agentRef: input?.agentRef,
    });
  }

  // ─── 6. Dispatch (manual operations) ────────────────────────────────────

  /**
   * Nothing ships from this queue. Promotion is Build release in the
   * API (it marks changesets promoted and emits CHANGESET_PROMOTED),
   * rollback is the API's rollback path (it emits
   * CHANGESET_ROLLED_BACK), and digest buttons only record decisions.
   * Older API and Slack builds enqueued `promote`, `rollback` and
   * `group_promote` jobs here after emitting their own events, so a job
   * still in the queue is logged and dropped rather than emitting a
   * second event.
   */
  async handleDispatch(name: string, data: any): Promise<void> {
    this.deps.logger.info(
      { name, changesetId: data?.changesetId ?? null },
      'dispatch: nothing to do; promotion and rollback run in the API',
    );
  }

  async handleWebhook(name: string, data: any): Promise<void> {
    this.deps.logger.info({ name }, 'webhook received');
    if (name === 'slack') {
      await handleSlackInteractivity(data?.event, {
        logger: this.deps.logger,
        eventlog: this.deps.eventlog,
      });
      return;
    }
    if (name === 'sentry') {
      await handleSentryWebhook({ payload: data?.event, logger: this.deps.logger });
      return;
    }
    if (name === 'github' && data?.event?.kind === 'issues') {
      // Issues as the backlog: a trusted issue becomes a queued task (no
      // run starts). Gated with GitHubTrustGate inside; the issue is
      // re-read from GitHub before acting on it.
      await handleIssuesWebhook(data.event.raw, { logger: this.deps.logger });
      return;
    }
    if (name === 'github' && data?.event?.kind === 'pull_request') {
      // A closed PR resolves the open approvals on it (merged or closed
      // outside the approval flow). The PR's state is re-read from
      // GitHub; nothing in the payload reaches an agent.
      await handlePullRequestWebhook(data.event.raw, { logger: this.deps.logger });
      return;
    }
    // Other GitHub events (issue_comment, …) and Linear events
    // are intentionally a no-op here: agents read GitHub only through the
    // tracker / VCS adapters at step time, which enforce trusted-only
    // intake. Anything that starts consuming GitHub webhook payloads as
    // agent input MUST first gate the item with `GitHubTrustGate`
    // (`@mergecrew/domain` github-trust): author with write access or the
    // mergecrew App, or the approval label applied by such a user; and
    // drop comments from anyone else. Fail closed on API errors.
  }

  // ─── Digest ─────────────────────────────────────────────────────────────

  /**
   * End-of-day digest dispatcher. The worker-cron `digestTick` enqueues
   * one of these per project at end-of-working-hours; we fan-out into the
   * configured channels. Email (#82) and per-org Slack workspace install
   * (#93) are still pending — for now Slack uses a global bot token.
   */
  async handleDigestDispatch(data: { organizationId: string; projectId: string; eod: string }): Promise<void> {
    const { organizationId, projectId, eod } = data;
    const channels: string[] = [];

    if (process.env.SLACK_BOT_TOKEN) {
      await this.digestSlack.add(
        'digest.slack',
        { organizationId, projectId, eod },
        { removeOnComplete: 1000, attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
      );
      channels.push('slack');
    } else {
      this.deps.logger.info({ projectId }, 'digest.dispatch: SLACK_BOT_TOKEN not set; skipping slack');
    }

    // Email opt-in: SMTP_URL or RESEND_API_KEY configured in any env, or
    // DIGEST_EMAIL_ENABLED=1 (the latter routes to the dev-mode console-
    // logger inside EmailClient).
    if (emailEnabledFromEnv() || process.env.DIGEST_EMAIL_ENABLED === '1') {
      await this.digestEmail.add(
        'digest.email',
        { organizationId, projectId, eod },
        { removeOnComplete: 1000, attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
      );
      channels.push('email');
    } else {
      this.deps.logger.info(
        { projectId },
        'digest.dispatch: neither SMTP_URL nor RESEND_API_KEY set; skipping email',
      );
    }

    await this.deps.eventlog.emit({
      organizationId,
      projectId,
      type: 'DIGEST_DISPATCHED',
      actor: { kind: 'system' },
      payload: { eod, channels },
    });
  }

  /**
   * Slack-channel fan-out. Loads project members + active changesets,
   * builds a block-kit digest, then DMs each member by email lookup.
   * Per-recipient errors are logged but don't fail the job — partial
   * delivery is better than retrying the whole thing.
   */
  async handleSlackDigest(data: { organizationId: string; projectId: string; eod: string }): Promise<void> {
    await dispatchSlackDigest({
      organizationId: data.organizationId,
      projectId: data.projectId,
      eod: new Date(data.eod),
      logger: this.deps.logger,
    });
  }

  /**
   * Email-channel fan-out. Loads project + active changesets, renders the
   * HTML digest template, and sends one email to all org members with a
   * resolvable email. Bounces/rejects are nodemailer's problem; the worker
   * retries on transport failure.
   */
  async handleEmailDigest(data: { organizationId: string; projectId: string; eod: string }): Promise<void> {
    await dispatchEmailDigest({
      organizationId: data.organizationId,
      projectId: data.projectId,
      eod: new Date(data.eod),
      logger: this.deps.logger,
    });
  }
}

function stableUuid(s: string): string {
  // Tiny deterministic UUID-like id for in-memory references.
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h << 5) - h + s.charCodeAt(i);
  return `00000000-0000-4000-a000-${(Math.abs(h) >>> 0).toString(16).padStart(12, '0')}`;
}

export { newRunIdForDate, shortId };
