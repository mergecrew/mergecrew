import type { Logger } from 'pino';
import {
  ORG_SPEND_LIMIT_REACHED,
  effectiveBaseBranch,
  StepSupersededError,
  orgSpendLimitStatus,
  updateStepIfCurrent,
  withTenant,
  type OrgSpendLimitStatus,
} from '@mergecrew/db';
import {
  RUN_BUDGET_EXHAUSTED,
  budgetTokens,
  reviewersStillPending,
  runOptionsOf,
  selectBudgetProfile,
  workflowReviewerRefs,
  type AgentDefinition,
  type BudgetProfile,
  type BudgetSpec,
  type MergecrewConfig,
  type RunOptions,
  type RunWhenDecision,
  type StepOutcome,
} from '@mergecrew/domain';
import { gitDiffNumstat, type VcsProvider } from '@mergecrew/adapters-vcs';
import { runBranchName } from '@mergecrew/skills';
import type { Eventlog } from '@mergecrew/eventlog';

/**
 * Runner-side gates for conditional agents (`runWhen`) and per-task
 * budget profiles. Kept out of step.ts so they can be tested against a
 * real database without running the agent loop.
 */

const REVIEWER_KIND = 'Reviewer';
const CODER_KIND = 'Coder';

// ─── Changed paths ──────────────────────────────────────────────────────

/**
 * Repo-relative paths the run's branch changes vs the base branch, from
 * the run's local workspace. Null when they can't be computed (no
 * connected repo, no clone, git error): callers treat that as "unknown"
 * and fail open.
 */
export async function changedPathsForRun(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workspacePath: string;
  /** The branch to diff (a branch update run's PR branch); else the run's changeset branch. */
  branch?: string;
}): Promise<string[] | null> {
  const { organizationId, projectId, runId, workspacePath } = opts;
  try {
    const repo = await withTenant(organizationId, (tx) =>
      tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
    );
    if (!repo) return null;
    const cs = opts.branch
      ? null
      : await withTenant(organizationId, (tx) =>
          tx.changeset.findFirst({
            where: { dailyRunId: runId },
            orderBy: { updatedAt: 'desc' },
            select: { branch: true },
          }),
        );
    const branch = opts.branch ?? cs?.branch ?? runBranchName(runId);
    const stats = await gitDiffNumstat(workspacePath, effectiveBaseBranch(repo), branch);
    return stats.map((s) => s.path);
  } catch {
    return null;
  }
}

// ─── Conditional agents ─────────────────────────────────────────────────

/**
 * Record a step whose `runWhen` didn't match as skipped: no model call,
 * no cost. A skipped Reviewer carries an `approve` verdict so the
 * review chain moves on exactly as if it had approved.
 */
export async function skipStepForRunWhen(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentRef: string;
  agentDef: AgentDefinition;
  decision: RunWhenDecision;
  eventlog: Eventlog;
  /** This dispatch's generation; 0 for a step never dispatched with one. */
  credentialGeneration?: number;
}): Promise<StepOutcome> {
  const { organizationId, projectId, runId, workflowRunId, stepId, agentRef, agentDef, decision, eventlog } = opts;
  const generation = opts.credentialGeneration ?? 0;
  const reason = decision.reason;
  const output = {
    skipped: true,
    skipReason: reason,
    runWhen: agentDef.runWhen ?? null,
    ...(agentDef.kind === REVIEWER_KIND
      ? { verdict: 'approve', reasoning: `Skipped: ${reason}.`, requestedChanges: [] as string[] }
      : {}),
  };
  const current = await withTenant(organizationId, (tx) =>
    updateStepIfCurrent(tx, { stepId, generation }, { output: output as any }),
  );
  if (!current) throw new StepSupersededError(stepId, generation);
  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: stepId,
    type: 'AGENT_STEP_SKIPPED',
    actor: { kind: 'system' },
    payload: { agentRef, agentKind: agentDef.kind, reason },
  });
  return { kind: 'completed', output: `skipped: ${reason}`, toolCallsMade: 0, totalTokens: 0 };
}

/**
 * Should an approving reviewer flip the PR to ready? Only when every
 * other applicable reviewer of this workflow has approved the current
 * diff, i.e. has a done `approve` step that finished after the latest
 * coder step. Reviewers whose `runWhen` doesn't match the diff don't
 * count. With a single reviewer this is always true (legacy behavior).
 */
export async function allApplicableReviewersApproved(opts: {
  organizationId: string;
  workflowRunId: string;
  agentRef: string;
  cfg: MergecrewConfig;
  changedPaths: string[] | null;
}): Promise<{ ready: boolean; pending: string[] }> {
  const { organizationId, workflowRunId, agentRef, cfg, changedPaths } = opts;
  const wfr = await withTenant(organizationId, (tx) =>
    tx.workflowRun.findUnique({ where: { id: workflowRunId }, select: { workflowId: true } }),
  );
  const others = (wfr ? workflowReviewerRefs(cfg, wfr.workflowId) : []).filter((r) => r !== agentRef);
  if (others.length === 0) return { ready: true, pending: [] };

  const steps = await withTenant(organizationId, (tx) =>
    tx.agentStep.findMany({
      where: { workflowRunId, status: 'done', agentKind: { in: [REVIEWER_KIND, CODER_KIND] } },
      select: { agentKind: true, input: true, output: true, finishedAt: true },
    }),
  );
  const lastCoder = steps
    .filter((s) => s.agentKind === CODER_KIND)
    .reduce((max, s) => Math.max(max, s.finishedAt?.getTime() ?? 0), 0);
  const approved = new Set<string>();
  for (const s of steps) {
    if (s.agentKind !== REVIEWER_KIND) continue;
    if ((s.finishedAt?.getTime() ?? 0) < lastCoder) continue;
    if ((s.output as { verdict?: string } | null)?.verdict !== 'approve') continue;
    const ref = (s.input as { agentRef?: string } | null)?.agentRef;
    if (ref) approved.add(ref);
  }
  const pending = reviewersStillPending({
    reviewerRefs: others,
    agents: cfg.agents,
    changedPaths,
    approvedRefs: approved,
  });
  return { ready: pending.length === 0, pending };
}

// ─── Budget profiles ────────────────────────────────────────────────────

export interface RunBudgetProfile {
  name: string;
  /** `run-option`: picked in the "Run now" dialog for this run. */
  source: 'intent-tag' | 'default' | 'run-option';
  unknownTag?: string;
  intentId: string | null;
  profile: BudgetProfile;
}

interface RecordedBudgetProfile {
  name: string | null;
  source?: 'intent-tag' | 'default' | 'run-option';
  unknownTag?: string;
  intentId?: string | null;
  run?: BudgetSpec;
}

/**
 * The run's budget profile. Decided once, at the run's first step, from
 * the intent the run works on (the one it picked up, else the task saved
 * on the run at start or the oldest queued intent — the one the planner
 * is about to pick up), and recorded on
 * `daily_runs.metadata.budgetProfile` so later steps, the run page and
 * reports all see the same answer. Null when the lifecycle defines no
 * budget profiles or none applies: agent budgets stay as configured.
 */
export async function resolveRunBudgetProfile(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  cfg: MergecrewConfig;
  eventlog: Eventlog;
}): Promise<RunBudgetProfile | null> {
  const { organizationId, projectId, runId, workflowRunId, stepId, cfg, eventlog } = opts;
  const profiles = cfg.budgetProfiles ?? {};
  if (Object.keys(profiles).length === 0) return null;

  const run = await withTenant(organizationId, (tx) =>
    tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true, taskIntentId: true } }),
  );
  const recorded = ((run?.metadata ?? {}) as { budgetProfile?: RecordedBudgetProfile }).budgetProfile;
  if (recorded) {
    if (!recorded.name) return null;
    const profile = profiles[recorded.name];
    // A lifecycle edit mid-run that removed the profile: no profile.
    if (!profile) return null;
    return {
      name: recorded.name,
      source: recorded.source ?? 'intent-tag',
      ...(recorded.unknownTag ? { unknownTag: recorded.unknownTag } : {}),
      intentId: recorded.intentId ?? null,
      profile,
    };
  }

  // Picked when the run was started. A name the lifecycle no longer
  // defines (edited since) falls through to the task's tag / default.
  const optionProfile = runOptionsOf(run?.metadata).budgetProfile;
  if (optionProfile && profiles[optionProfile]) {
    return recordBudgetProfile({
      ...opts,
      selected: { name: optionProfile, source: 'run-option' },
      intentId: run?.taskIntentId ?? null,
    });
  }

  const intent =
    (await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: { projectId, pickedUpRunId: runId },
        orderBy: { createdAt: 'asc' },
        select: { id: true, body: true },
      }),
    )) ??
    // The task saved on the run at start, which the planner claims first.
    (run?.taskIntentId
      ? await withTenant(organizationId, (tx) =>
          tx.intentInboxItem.findFirst({
            where: { id: run.taskIntentId!, projectId, status: 'queued' },
            select: { id: true, body: true },
          }),
        )
      : null) ??
    (await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: { projectId, status: 'queued' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, body: true },
      }),
    ));
  return recordBudgetProfile({ ...opts, selected: selectBudgetProfile(cfg, intent?.body), intentId: intent?.id ?? null });
}

/** Save the run's budget profile decision on the run and announce it. */
async function recordBudgetProfile(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  cfg: MergecrewConfig;
  eventlog: Eventlog;
  selected: { name: string; source: RunBudgetProfile['source']; unknownTag?: string } | null;
  intentId: string | null;
}): Promise<RunBudgetProfile | null> {
  const { organizationId, projectId, runId, workflowRunId, stepId, cfg, eventlog, selected } = opts;
  const intent = opts.intentId ? { id: opts.intentId } : null;
  const profile = selected ? cfg.budgetProfiles?.[selected.name] : undefined;
  const record: RecordedBudgetProfile = {
    name: selected?.name ?? null,
    ...(selected ? { source: selected.source } : {}),
    ...(selected?.unknownTag ? { unknownTag: selected.unknownTag } : {}),
    intentId: intent?.id ?? null,
    ...(profile?.run ? { run: profile.run } : {}),
  };
  await withTenant(organizationId, async (tx) => {
    const fresh = await tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } });
    const metadata = (fresh?.metadata ?? {}) as Record<string, unknown>;
    await tx.dailyRun.update({
      where: { id: runId },
      data: { metadata: { ...metadata, budgetProfile: record } as any },
    });
  });
  if (!selected || !profile) return null;
  await eventlog.emit({
    organizationId,
    projectId,
    dailyRunId: runId,
    workflowRunId,
    agentStepId: stepId,
    type: 'BUDGET_PROFILE_APPLIED',
    actor: { kind: 'system' },
    payload: {
      profile: selected.name,
      source: selected.source,
      ...(selected.unknownTag ? { unknownTag: selected.unknownTag } : {}),
      intentId: intent?.id ?? null,
      run: profile.run ?? null,
      agents: profile.agents ?? {},
    },
  });
  return { ...selected, intentId: intent?.id ?? null, profile };
}

/** The options the run was started with ("Run now" dialog). Empty for scheduled runs. */
export async function loadRunOptions(organizationId: string, runId: string): Promise<RunOptions> {
  const run = await withTenant(organizationId, (tx) =>
    tx.dailyRun.findUnique({ where: { id: runId }, select: { metadata: true } }),
  );
  return runOptionsOf(run?.metadata);
}

/**
 * Add the run's one-off instruction to an agent's input: a
 * `runInstruction` field and a sentence in `instruction` pointing at it.
 * The task the run works on is not changed. Inputs that aren't objects,
 * and runs without an instruction, are returned as they are.
 */
export function withRunInstruction<T>(input: T, runInstruction: string | undefined): T {
  if (!runInstruction || typeof input !== 'object' || input === null) return input;
  const obj = input as Record<string, unknown>;
  const note =
    ' The person who started this run added an instruction for this run only (`runInstruction`).' +
    ' Follow it together with the task; where they conflict, the instruction wins.';
  return {
    ...obj,
    instruction: typeof obj.instruction === 'string' ? obj.instruction + note : note.trim(),
    runInstruction,
  } as T;
}

/** Everything the run's model turns cost so far, across all steps. */
export async function loadRunSpend(
  organizationId: string,
  runId: string,
): Promise<{ tokens: number; usd: number }> {
  const turns = await withTenant(organizationId, (tx) =>
    tx.modelTurn.findMany({
      where: { step: { workflowRun: { dailyRunId: runId } } },
      select: {
        inputTokens: true,
        outputTokens: true,
        cacheWriteTokens: true,
        usdEstimate: true,
      },
    }),
  );
  return {
    // New tokens only (`budgetTokens`): cache reads of the re-sent
    // conversation aren't counted again on every turn (#888).
    tokens: turns.reduce((sum, t) => sum + budgetTokens(t), 0),
    usd: turns.reduce((sum, t) => sum + Number(t.usdEstimate), 0),
  };
}

/**
 * The org's monthly spend limit and month-to-date spend (#888). Read at
 * step entry and before every model call: other runs spend against the
 * same limit, so it can't be fixed when the step starts.
 */
export async function loadOrgSpendLimit(organizationId: string): Promise<OrgSpendLimitStatus> {
  return withTenant(organizationId, (tx) => orgSpendLimitStatus(tx, organizationId));
}

/** True for a stop reason from the org's monthly spend limit. */
export function isOrgSpendLimitStop(reason: string | undefined): boolean {
  return (reason ?? '').startsWith(ORG_SPEND_LIMIT_REACHED);
}

/**
 * `run_budget_exhausted: budget cap reached, …` reason the orchestrator
 * recognizes. `source` says what set the cap (`runCapSource`).
 */
export function runBudgetStopReason(
  source: string,
  cap: BudgetSpec,
  spent: { tokens: number; usd: number },
): string {
  const parts: string[] = [];
  if (cap.usd !== undefined) parts.push(`$${spent.usd.toFixed(2)} of $${cap.usd.toFixed(2)}`);
  if (cap.tokens !== undefined) parts.push(`${spent.tokens} of ${cap.tokens} tokens`);
  return `${RUN_BUDGET_EXHAUSTED}: budget cap reached, run spent ${parts.join(', ')}${source ? ` (${source})` : ''}`;
}

/**
 * Close what the run has open when its whole-run budget runs out: every
 * PR it opened is commented on and closed, and every changeset (with or
 * without a PR) is marked blocked so nothing opens a PR for it later.
 * The branch stays on the remote for inspection. Best-effort per
 * changeset; returns the PR numbers it closed.
 */
export async function closeRunChangesetsForBudget(opts: {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  vcs: VcsProvider | undefined;
  reason: string;
  eventlog: Eventlog;
  logger: Logger;
  /** What stopped the run: its own cap (default) or the org's monthly spend limit. */
  kind?: typeof RUN_BUDGET_EXHAUSTED | typeof ORG_SPEND_LIMIT_REACHED;
}): Promise<number[]> {
  const { organizationId, projectId, runId, workflowRunId, vcs, reason, eventlog, logger } = opts;
  const kind = opts.kind ?? RUN_BUDGET_EXHAUSTED;
  const heading =
    kind === ORG_SPEND_LIMIT_REACHED
      ? 'run stopped: the organization reached its monthly spend limit.'
      : 'run stopped at its budget cap.';
  const changesets = await withTenant(organizationId, (tx) =>
    tx.changeset.findMany({
      where: {
        dailyRunId: runId,
        status: { in: ['proposed', 'building', 'testing', 'tests_failed', 'pr_open'] },
      },
      select: { id: true, prNumber: true },
    }),
  );
  if (changesets.length === 0) return [];
  const repo = await withTenant(organizationId, (tx) =>
    tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
  );
  const repoRef = repo
    ? {
        installationId: repo.installationId,
        repoId: repo.repoId ?? undefined,
        repoFullName: repo.repoFullName,
        defaultBranch: effectiveBaseBranch(repo),
      }
    : null;
  const closed: number[] = [];
  for (const cs of changesets) {
    let prClosed = false;
    if (cs.prNumber && vcs && repoRef) {
      try {
        await vcs
          .postReview(repoRef, cs.prNumber, {
            event: 'comment',
            body: `**Mergecrew: ${heading}** ${reason}. Closing this PR; the branch stays for reference.`,
          })
          .catch(() => undefined);
        await vcs.closePullRequest(repoRef, cs.prNumber);
        prClosed = true;
        closed.push(cs.prNumber);
      } catch (err) {
        logger.warn(
          { changesetId: cs.id, prNumber: cs.prNumber, err: (err as Error)?.message ?? err },
          'run budget: closing the PR failed; changeset still marked blocked',
        );
      }
    }
    await withTenant(organizationId, (tx) =>
      tx.changeset.update({
        where: { id: cs.id },
        data: {
          status: 'blocked',
          blockedReason: { kind, detail: reason, prClosed } as any,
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
      payload: { reason: kind, prNumber: cs.prNumber, prClosed },
    });
  }
  return closed;
}
