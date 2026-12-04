import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  MAX_RUNS_PER_START,
  NotFoundError,
  RUN_INSTRUCTION_MAX,
  RUN_USD_CAP_MAX,
  ValidationError,
  runBatchOf,
  runTaskColumns,
  splitTaskBody,
  type MergecrewConfig,
  type RunOptions,
} from '@mergecrew/domain';
import { RUN_CANCEL_CHANNEL, type RunCancelMessage } from '@mergecrew/eventlog';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { QueueService } from '../../common/queue.service.js';
import { EventlogService } from '../../common/eventlog.service.js';
import { TelemetryService } from '../../common/telemetry.service.js';
import { isTrustedOrgId } from '../../common/trusted-orgs.js';
import { getGitHubAppCredentials, pullRequestStateOf, type PullRequestState } from '@mergecrew/adapters-vcs';
import { effectiveBaseBranch, orgSpendLimitStatus, spendLimitReachedMessage, type Prisma } from '@mergecrew/db';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { USAGE_SUM, startOfUtcMonth, sumSpendUsd, usageByRun } from '../../common/spend.js';
import {
  WEB_SEARCH_SKILL,
  ZERO_USAGE,
  costByStep,
  costSummary,
  efficiencySummary,
  mergedPrCount,
  usageFromGroup,
  type UsageTotals,
} from './run-cost.js';
import {
  durationMs,
  firstLine,
  linkedIssue,
  runAgents,
  runGoal,
  runOutcome,
  runPrs,
  runTitle,
} from './run-list.js';
import { parseRunNowRequest, planningAgentKind, profileRunCaps } from './run-now-options.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Queued tasks the Run-now dialog lists. */
const RUN_NOW_QUEUE_LIST = 50;

const RUN_STATUSES = ['pending', 'running', 'paused_rate_limit', 'paused_gate', 'done', 'failed', 'cancelled'] as const;

export interface RunListOptions {
  limit?: number;
  /** 1-based page number. */
  page?: number;
  status?: string;
  /** true: only runs that opened a PR; false: only runs that didn't. */
  hasPr?: boolean;
  /** Search over task text, change titles and PR numbers ("#31" or "31"). */
  q?: string;
}

export interface RunListSummary {
  /** All runs in the project, whatever the filters. */
  runs: number;
  byStatus: Record<string, number>;
  /** Runs that opened at least one PR. */
  withPr: number;
  spentAllTimeUsd: number;
  /** Since `monthStart` (UTC), the window the monthly spend cap uses. */
  spentThisMonthUsd: number;
  monthStart: string;
}

/** Runs the efficiency summary covers by default, and at most. */
export const EFFICIENCY_DEFAULT_RUNS = 20;
export const EFFICIENCY_MAX_RUNS = 100;

type RepoRef = {
  vcsProvider: string;
  installationId: string;
  repoId: string;
  repoFullName: string;
  defaultBranch: string;
  basePrBranch: string | null;
  disabledAt?: Date | null;
};

const REPO_SELECT = {
  vcsProvider: true,
  installationId: true,
  repoId: true,
  repoFullName: true,
  defaultBranch: true,
  basePrBranch: true,
  disabledAt: true,
} as const;

/** Merged PRs among a run's changesets, one per PR number. */
function mergedPrsOf(
  changesets: Array<{ status: string; prNumber: number | null; prUrl: string | null }>,
  states: Map<number, PullRequestState>,
): number {
  const seen = new Set<number>();
  const prs: Array<{ state: string | null; changesetStatus: string }> = [];
  for (const c of changesets) {
    if (!c.prUrl || c.prNumber == null || seen.has(c.prNumber)) continue;
    seen.add(c.prNumber);
    prs.push({ state: states.get(c.prNumber) ?? null, changesetStatus: c.status });
  }
  return mergedPrCount(prs);
}

const PR_STATE_TTL_MS = 60_000;
const PR_STATE_TIMEOUT_MS = 2_500;
const PR_STATE_CACHE = new Map<string, { at: number; states: Map<number, PullRequestState> }>();

/** Tests only: forget cached PR states. */
export function clearPrStateCache(): void {
  PR_STATE_CACHE.clear();
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const arr = out.get(k);
    if (arr) arr.push(it);
    else out.set(k, [it]);
  }
  return out;
}

function clampInt(v: number | undefined, dflt: number, min: number, max: number): number {
  if (v === undefined || !Number.isFinite(v)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Prisma filter for the runs list. Unknown statuses are ignored. */
export function runListWhere(projectId: string, opts: RunListOptions): Prisma.DailyRunWhereInput {
  const status = RUN_STATUSES.find((st) => st === opts.status);
  const and: Prisma.DailyRunWhereInput[] = [];
  if (opts.hasPr === true) and.push({ changesets: { some: { prUrl: { not: null } } } });
  if (opts.hasPr === false) and.push({ changesets: { none: { prUrl: { not: null } } } });
  const q = opts.q?.trim().slice(0, 200);
  if (q) {
    const or: Prisma.DailyRunWhereInput[] = [
      { taskTitle: { contains: q, mode: 'insensitive' } },
      { taskGoal: { contains: q, mode: 'insensitive' } },
      { intentsPicked: { some: { body: { contains: q, mode: 'insensitive' } } } },
      { changesets: { some: { title: { contains: q, mode: 'insensitive' } } } },
    ];
    const pr = /^#?(\d{1,9})$/.exec(q);
    if (pr) or.push({ changesets: { some: { prNumber: Number(pr[1]) } } });
    and.push({ OR: or });
  }
  return {
    projectId,
    ...(status ? { status } : {}),
    ...(and.length ? { AND: and } : {}),
  };
}

/** The first line under a "Goal" heading in a plan, if the plan has one. */
export function planGoal(md: string): string | null {
  const m = /^#{1,6}\s*Goal\s*$\n+([\s\S]*?)(?:\n\s*\n|\n#|$)/im.exec(md);
  return m?.[1]?.trim() || null;
}

@Injectable()
export class RunService {
  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private queue: QueueService,
    private eventlogSvc: EventlogService,
    private telemetry: TelemetryService,
  ) {}

  /**
   * Runs for the project's runs page (#946, #958).
   *
   * Each row carries what someone needs to tell runs apart: a title
   * (the task's first line, the plan's goal or the change's title), a
   * one-line outcome, its PRs with their GitHub state, a linked issue,
   * the agents that ran, duration, cost and trigger.
   *
   * `summary` covers the whole project, whatever the filters or page:
   * run counts and spend all time and this month (UTC), summed from
   * `llm_invocations` like the org budget and spend cap (common/spend.ts).
   *
   * Queries per page: one for the runs (relations included), one count,
   * one grouped spend sum, the summary aggregates, and at most one
   * planner lookup and one GitHub call (cached). No per-row queries.
   */
  async list(projectSlug: string, opts: RunListOptions) {
    const t = this.tenant.require();
    const orgId = t.organizationId;
    const project = await this.prisma.withTenant(orgId, (tx) =>
      tx.project.findFirst({
        where: { slug: projectSlug, organizationId: orgId },
        select: {
          id: true,
          connectedRepo: {
            select: {
              vcsProvider: true,
              installationId: true,
              repoId: true,
              repoFullName: true,
              defaultBranch: true,
              basePrBranch: true,
              disabledAt: true,
            },
          },
        },
      }),
    );
    if (!project) throw new NotFoundError();

    const pageSize = clampInt(opts.limit, 30, 1, 100);
    const page = clampInt(opts.page, 1, 1, 10_000);
    const where = runListWhere(project.id, opts);

    const [rows, total] = await this.prisma.withTenant(orgId, (tx) =>
      Promise.all([
        tx.dailyRun.findMany({
          where,
          orderBy: { scheduledAt: 'desc' },
          take: pageSize,
          skip: (page - 1) * pageSize,
          include: {
            workflowRuns: {
              select: {
                steps: {
                  select: { id: true, agentKind: true, status: true, failureReason: true, startedAt: true },
                },
              },
            },
            changesets: {
              select: { title: true, status: true, prNumber: true, prUrl: true, branch: true },
              orderBy: { createdAt: 'asc' },
            },
            intentsPicked: {
              select: { body: true, sourceKey: true },
              orderBy: { createdAt: 'asc' },
              take: 3,
            },
          },
        }),
        tx.dailyRun.count({ where }),
      ]),
    );

    const ids = rows.map((r) => r.id);
    // Runs with no task and no change: try the plan's stated goal.
    const needPlan = rows
      .filter((r) => !r.taskTitle && r.intentsPicked.length === 0 && r.changesets.length === 0)
      .map((r) => r.id);
    const stepRun = new Map<string, string>();
    for (const r of rows) for (const w of r.workflowRuns) for (const st of w.steps) stepRun.set(st.id, r.id);
    const [usageRows, searchesByStep, planGoals, summary] = await Promise.all([
      this.prisma.withTenant(orgId, (tx) => usageByRun(tx, orgId, ids)),
      this.webSearchesByStep(orgId, [...stepRun.keys()]),
      this.planGoals(orgId, needPlan),
      this.summary(orgId, project.id),
    ]);
    const usage = new Map<string, UsageTotals>();
    for (const g of usageRows) if (g.runId) usage.set(g.runId, usageFromGroup(g));
    const searchesByRun = new Map<string, number>();
    for (const [stepId, n] of searchesByStep) {
      const runId = stepRun.get(stepId);
      if (runId) searchesByRun.set(runId, (searchesByRun.get(runId) ?? 0) + n);
    }

    const repo = project.connectedRepo && !project.connectedRepo.disabledAt ? project.connectedRepo : null;
    const prNumbers = rows.flatMap((r) => r.changesets.filter((c) => c.prUrl).map((c) => c.prNumber ?? 0));
    const prStates = await this.prStates(orgId, repo, prNumbers);

    const items = rows.map(({ workflowRuns, changesets, intentsPicked, ...run }) => {
      const steps = workflowRuns.flatMap((w) => w.steps);
      const prs = runPrs(changesets, prStates);
      const { title, source } = runTitle({
        taskTitle: run.taskTitle,
        intents: intentsPicked,
        planGoal: planGoals.get(run.id) ?? null,
        changesets,
      });
      return {
        ...run,
        title,
        titleSource: source,
        goal: runGoal(run.taskGoal),
        outcome: runOutcome({ status: run.status, steps, changesets, prs }),
        prs,
        issue: linkedIssue(intentsPicked, repo),
        agents: runAgents(steps),
        durationMs: durationMs(run.startedAt, run.finishedAt),
        totalUsdEstimate: usage.get(run.id)?.usd ?? 0,
        // Same rows as totalUsdEstimate (run-cost.ts has the formulas).
        cost: costSummary(usage.get(run.id) ?? ZERO_USAGE, {
          webSearches: searchesByRun.get(run.id) ?? 0,
          mergedPrs: mergedPrsOf(changesets, prStates),
        }),
        prCount: prs.length,
        branch: changesets[0]?.branch ?? null,
        trigger: (run.metadata as { manual?: boolean } | null)?.manual ? 'manual' : 'scheduled',
      };
    });
    return { items, total, page, pageSize, summary };
  }

  /**
   * Project-wide numbers for the runs page and project overview. Spend
   * comes from the same helper as the org budget and spend cap, so the
   * "this month" figure here matches the cap's month-to-date exactly.
   */
  private async summary(orgId: string, projectId: string): Promise<RunListSummary> {
    const now = new Date();
    const monthStart = startOfUtcMonth(now);
    const [byStatus, withPr, spentAllTimeUsd, spentThisMonthUsd] = await this.prisma.withTenant(orgId, (tx) =>
      Promise.all([
        tx.dailyRun.groupBy({ by: ['status'], where: { projectId }, _count: { _all: true } }),
        tx.dailyRun.count({ where: { projectId, changesets: { some: { prUrl: { not: null } } } } }),
        sumSpendUsd(tx, { organizationId: orgId, projectId }),
        sumSpendUsd(tx, { organizationId: orgId, projectId, since: monthStart }),
      ]),
    );
    const counts: Record<string, number> = {};
    for (const g of byStatus) counts[g.status] = g._count._all;
    return {
      runs: Object.values(counts).reduce((a, b) => a + b, 0),
      byStatus: counts,
      withPr,
      spentAllTimeUsd,
      spentThisMonthUsd,
      monthStart: monthStart.toISOString(),
    };
  }

  /** The "Goal" line of each run's plan, for runs that have nothing better to show. */
  private async planGoals(orgId: string, runIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (runIds.length === 0) return out;
    const steps = await this.prisma.withTenant(orgId, (tx) =>
      tx.agentStep.findMany({
        where: {
          organizationId: orgId,
          agentKind: 'Planner',
          status: 'done',
          workflowRun: { dailyRunId: { in: runIds } },
        },
        select: { output: true, workflowRun: { select: { dailyRunId: true } } },
      }),
    );
    for (const s of steps) {
      const md = (s.output as { planMarkdown?: unknown } | null)?.planMarkdown;
      const goal = typeof md === 'string' ? planGoal(md) : null;
      if (goal && !out.has(s.workflowRun.dailyRunId)) out.set(s.workflowRun.dailyRunId, goal);
    }
    return out;
  }

  /**
   * PR states from GitHub for a page of runs: one batch lookup, cached for
   * a minute per repo and bounded by a short timeout. On any failure the
   * rows fall back to the state mergecrew recorded on the changeset.
   */
  private async prStates(
    orgId: string,
    repo: {
      vcsProvider: string;
      installationId: string;
      repoId: string;
      repoFullName: string;
      defaultBranch: string;
      basePrBranch: string | null;
    } | null,
    numbers: number[],
  ): Promise<Map<number, PullRequestState>> {
    const wanted = [...new Set(numbers.filter((n) => n > 0))];
    if (!repo || repo.vcsProvider !== 'github' || wanted.length === 0) return new Map();
    const key = `${orgId}:${repo.repoFullName}`;
    const cached = PR_STATE_CACHE.get(key);
    const fresh = cached && Date.now() - cached.at < PR_STATE_TTL_MS;
    if (fresh && wanted.every((n) => cached.states.has(n))) return cached.states;
    const creds = getGitHubAppCredentials();
    if (!creds) return cached?.states ?? new Map();
    try {
      const provider = githubProviderForOrg(this.prisma, orgId, creds);
      const snapshots = await withTimeout(
        provider.getPullRequestSnapshots(
          {
            installationId: repo.installationId,
            repoId: repo.repoId,
            repoFullName: repo.repoFullName,
            defaultBranch: effectiveBaseBranch(repo),
          },
          wanted,
          { withChecks: false },
        ),
        PR_STATE_TIMEOUT_MS,
      );
      const states = new Map([...snapshots].map(([n, pr]) => [n, pullRequestStateOf(pr)] as const));
      const merged = new Map([...(fresh ? cached.states : []), ...states]);
      PR_STATE_CACHE.set(key, { at: Date.now(), states: merged });
      return merged;
    } catch {
      return cached?.states ?? new Map();
    }
  }

  /**
   * Resolve a run by id, scoped explicitly to the tenant org and — when the
   * route carries one — the `:projectSlug`. Never rely on RLS alone here:
   * a run id from another org (or another project in this org) is a 404.
   */
  async get(runId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const run = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.dailyRun.findFirst({
        where: {
          id: runId,
          organizationId: t.organizationId,
          ...(projectSlug !== undefined
            ? { project: { slug: projectSlug, organizationId: t.organizationId, deletedAt: null } }
            : {}),
        },
      }),
    );
    if (!run) throw new NotFoundError();
    return run;
  }

  /**
   * Why runs can't start for this project right now, or null when they
   * can: runs paused (org or project), no usable runner profile, no
   * connected repo, no dev deploy target, no lifecycle. "Run now" and
   * the Run-now dialog's options share it, so the dialog says the same
   * thing the button would.
   */
  private async startBlocker(
    organizationId: string,
    project: {
      id: string;
      runsPausedAt: Date | null;
      runsPauseReason: string | null;
      organization: { runsPausedAt: Date | null; runsPauseReason: string | null };
      connectedRepo: unknown;
      deployTargets: Array<{ kind: string }>;
    },
  ): Promise<string | null> {
    // Operator kill switch (#625). Org-scope pause beats project-scope —
    // it would still be blocked at the orchestrator's defensive check
    // either way, but raising here keeps the error close to the click
    // and shows the reason in the UI tooltip.
    if (project.organization.runsPausedAt) {
      return `runs paused org-wide${
        project.organization.runsPauseReason ? `: ${project.organization.runsPauseReason}` : ''
      }`;
    }
    if (project.runsPausedAt) {
      return `runs paused for this project${project.runsPauseReason ? `: ${project.runsPauseReason}` : ''}`;
    }
    // Org monthly spend limit (#888, $100 unless the org set its own or
    // turned it off). The orchestrator re-checks when the run comes due.
    const spendLimit = await this.prisma.withTenant(organizationId, (tx) =>
      orgSpendLimitStatus(tx, organizationId),
    );
    if (spendLimit.reached) return spendLimitReachedMessage(spendLimit);
    // Per-org runner profile gate (V2.af / ADR-0008, V2.ag / #786).
    // The orchestrator also fails closed for unsupported kinds, but
    // rejecting at the API keeps the error close to the click and
    // avoids a one-step run landing in `failed` with no obvious
    // explanation. `instance_builtin`, `agent`, and `fargate_byo`
    // have working consumers; `github_actions` (#772) is planned.
    const profile = await this.prisma.withTenant(organizationId, (tx) =>
      tx.runnerProfile.findUnique({
        where: { organizationId },
        select: { kind: true },
      }),
    );
    const profileKind = profile?.kind ?? 'none';
    // The orchestrator re-checks this at dispatch; rejecting here keeps
    // the error close to the click (ADR-0006, trust keyed on org UUID).
    if (profileKind === 'instance_builtin' && !isTrustedOrgId(organizationId)) {
      return 'this org is not trusted for the built-in runner — configure a runner profile from Settings → Runner';
    }
    const supportedKinds = new Set(['instance_builtin', 'agent', 'fargate_byo', 'github_actions']);
    if (!supportedKinds.has(profileKind)) {
      return profileKind === 'none'
        ? 'configure a runner profile from Settings → Runner before starting runs'
        : `runner profile '${profileKind}' is not yet supported`;
    }
    if (!project.connectedRepo) {
      return 'project is paused — connect a GitHub repo from Settings → Integrations to enable runs';
    }
    const hasDevTarget = project.deployTargets.some((dt) => dt.kind === 'dev');
    if (!hasDevTarget) {
      return 'project is paused — add a dev deploy target from Settings → Deploy targets to enable runs';
    }
    return null;
  }

  private async runProject(organizationId: string, projectSlug: string) {
    const project = await this.prisma.withTenant(organizationId, (tx) =>
      tx.project.findFirst({
        where: { slug: projectSlug, organizationId },
        include: {
          connectedRepo: true,
          deployTargets: true,
          organization: {
            select: { runsPausedAt: true, runsPauseReason: true },
          },
        },
      }),
    );
    if (!project) throw new NotFoundError();
    return project;
  }

  /**
   * What the "Run now" dialog offers for this project: the queued tasks
   * (oldest first, the order runs take them), the lifecycle's budget
   * profiles with their whole-run caps (for the estimate), whether a
   * plan-only run is possible, the limits, and why runs can't start
   * right now (pause, setup), if they can't.
   */
  async runNowOptions(projectSlug: string) {
    const t = this.tenant.require();
    const project = await this.runProject(t.organizationId, projectSlug);
    const [blockedReason, lifecycle, queued] = await Promise.all([
      this.startBlocker(t.organizationId, project),
      this.prisma.withTenant(t.organizationId, (tx) =>
        tx.lifecycle.findFirst({
          where: { projectId: project.id },
          orderBy: { version: 'desc' },
          select: { parsed: true },
        }),
      ),
      this.prisma.withTenant(t.organizationId, (tx) =>
        tx.intentInboxItem.findMany({
          where: { projectId: project.id, organizationId: t.organizationId, status: INTENT_STATUS_QUEUED },
          orderBy: { createdAt: 'asc' },
          take: RUN_NOW_QUEUE_LIST,
          select: { id: true, body: true, createdAt: true },
        }),
      ),
    ]);
    const cfg = (lifecycle?.parsed ?? null) as Partial<MergecrewConfig> | null;
    const planner = planningAgentKind(project, cfg);
    return {
      blockedReason: blockedReason ?? (lifecycle ? null : 'project has no lifecycle — save a mergecrew.yaml from the Lifecycle page to enable runs'),
      queued: queued.map((q) => {
        const { budgetTag, title } = splitTaskBody(q.body);
        return { id: q.id, title: firstLine(title) ?? '', budgetTag, createdAt: q.createdAt };
      }),
      budgetProfiles: profileRunCaps(cfg),
      planOnly: { supported: planner !== null, agentKind: planner },
      limits: { maxRuns: MAX_RUNS_PER_START, maxUsdCap: RUN_USD_CAP_MAX, instructionMax: RUN_INSTRUCTION_MAX },
    };
  }

  /**
   * Start runs now ("Run now").
   *
   * Without options (an empty body, or `{ intentId }` from the Tasks
   * page and onboarding) this starts one run, as before: on the given
   * task, or on whatever the Planner / PM claims.
   *
   * With options (the Run-now dialog):
   * - `intentIds` / `next`: the tasks to work on. One run per task, run
   *   one after another (a batch), never side by side: each run claims
   *   one task, and a batch keeps the spend of a start predictable. At
   *   most MAX_RUNS_PER_START. `next: N` takes the N oldest queued tasks
   *   (fewer when fewer are queued).
   * - `instruction`: with tasks, extra context for each run only (the
   *   tasks are not changed). Without tasks (or none queued for `next`),
   *   the instruction is queued as a new task and the run works on it.
   * - `budgetProfile`: a lifecycle budget profile for these runs.
   * - `usdCap`: hard USD cap per run; reaching it fails the run with
   *   "budget cap reached".
   * - `planOnly`: stop each run after its Planner / PM; the task goes
   *   back to the queue.
   *
   * Preconditions are checked here rather than letting the orchestrator
   * silently skip: runs not paused, a usable runner profile, a connected
   * repo, a dev deploy target and a lifecycle (#229, #252, #625).
   * Every run is pre-created as `pending` so the API can return ids
   * (#407); only the first is queued, the orchestrator starts the next
   * one when it ends.
   */
  async runNow(projectSlug: string, body: unknown = {}) {
    const t = this.tenant.require();
    const req = parseRunNowRequest(body);
    const project = await this.runProject(t.organizationId, projectSlug);
    const blocked = await this.startBlocker(t.organizationId, project);
    if (blocked) throw new ValidationError(blocked);
    // Lifecycle precondition (#252). The orchestrator's run.due handler
    // also bails when no lifecycle exists; rejecting at the API instead
    // gives a clear error to the operator rather than a silent skip.
    // The version is captured at enqueue time so a mid-run YAML edit
    // doesn't shift this run's graph.
    const lifecycle = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } }),
    );
    if (!lifecycle) {
      throw new ValidationError(
        'project has no lifecycle — save a mergecrew.yaml from the Lifecycle page to enable runs',
      );
    }
    const cfg = ((lifecycle as { parsed?: unknown }).parsed ?? null) as Partial<MergecrewConfig> | null;
    if (req.budgetProfile && !cfg?.budgetProfiles?.[req.budgetProfile]) {
      throw new ValidationError(`The lifecycle has no budget profile named "${req.budgetProfile}".`);
    }
    if (req.planOnly && !planningAgentKind(project, cfg)) {
      throw new ValidationError(
        'A plan-only run needs a Planner or PM agent, and this project’s runs have neither.',
      );
    }

    // The tasks the runs work on, in run order.
    let tasks: Array<{ id: string; body: string }> = [];
    if (req.intentIds) {
      for (const id of req.intentIds) tasks.push(await this.queuedTask(t.organizationId, project.id, id));
    } else if (req.next) {
      tasks = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.intentInboxItem.findMany({
          where: { projectId: project.id, organizationId: t.organizationId, status: INTENT_STATUS_QUEUED },
          orderBy: { createdAt: 'asc' },
          take: req.next,
          select: { id: true, body: true },
        }),
      );
      if (tasks.length === 0 && !req.instruction) {
        throw new ValidationError('No tasks are queued. Add a task, or write an instruction for this run.');
      }
    }
    // An instruction with no task to attach to becomes the run's task.
    let instructionIsTask = false;
    if (tasks.length === 0 && req.instruction) {
      const created = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.intentInboxItem.create({
          data: {
            organizationId: t.organizationId,
            projectId: project.id,
            submittedByUserId: t.userId ?? null,
            body: req.instruction!,
          },
          select: { id: true, body: true },
        }),
      );
      tasks = [created];
      instructionIsTask = true;
    }

    const runOptions: RunOptions = {
      ...(req.instruction && !instructionIsTask ? { instruction: req.instruction } : {}),
      ...(req.budgetProfile ? { budgetProfile: req.budgetProfile } : {}),
      ...(req.usdCap !== undefined ? { usdCap: req.usdCap } : {}),
      ...(req.planOnly ? { planOnly: true } : {}),
    };
    const batch = tasks.length > 1 ? { id: randomUUID(), total: tasks.length } : null;
    const slots: Array<{ id: string; body: string } | null> = tasks.length > 0 ? tasks : [null];
    const base = Date.now();
    const runs = await this.prisma.withTenant(t.organizationId, async (tx) => {
      const out: Array<{ id: string }> = [];
      for (const [i, task] of slots.entries()) {
        out.push(
          await tx.dailyRun.create({
            data: {
              organizationId: t.organizationId,
              projectId: project.id,
              lifecycleId: lifecycle.id,
              // A millisecond apart, so the batch keeps its order.
              scheduledAt: new Date(base + i),
              status: 'pending',
              metadata: {
                manual: true,
                ...(req.withOptions ? { runOptions } : {}),
                ...(batch ? { batch: { ...batch, index: i + 1 } } : {}),
              } as unknown as Prisma.InputJsonValue,
              // "Run now" on a task: the run is for that task, so it's
              // saved on the run from the start and the Planner / PM
              // claims it rather than the oldest queued one. Without a
              // task the orchestrator records the one the run picks up.
              ...(task ? runTaskColumns(task) : {}),
            },
          }),
        );
      }
      return out;
    });
    await this.queue.get('run.due').add(
      'run.due',
      { organizationId: t.organizationId, projectId: project.id, runId: runs[0]!.id, manual: true },
      { removeOnComplete: 1000, removeOnFail: 1000 },
    );
    return {
      queued: true,
      projectId: project.id,
      runId: runs[0]!.id,
      ...(req.withOptions
        ? {
            runIds: runs.map((r) => r.id),
            ...(instructionIsTask ? { createdTaskId: tasks[0]!.id } : {}),
          }
        : {}),
    };
  }

  /** A queued task in this project, for a run started on it. 400 otherwise. */
  private async queuedTask(organizationId: string, projectId: string, intentId: string) {
    if (typeof intentId !== 'string' || !UUID_RE.test(intentId)) {
      throw new ValidationError('intentId must be a task id');
    }
    const intent = await this.prisma.withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: { id: intentId, projectId, organizationId },
        select: { id: true, body: true, status: true },
      }),
    );
    if (!intent) throw new ValidationError('There is no such task in this project.');
    if (intent.status !== INTENT_STATUS_QUEUED) {
      throw new ValidationError(
        intent.status === INTENT_STATUS_PICKED_UP
          ? 'A run already picked this task up.'
          : 'This task was cancelled.',
      );
    }
    return intent;
  }

  /** `web.search` tool calls per step, for the given steps. */
  private async webSearchesByStep(orgId: string, stepIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (stepIds.length === 0) return out;
    const rows = await this.prisma.withTenant(orgId, (tx) =>
      tx.toolCall.groupBy({
        by: ['agentStepId'],
        where: { organizationId: orgId, agentStepId: { in: stepIds }, skillName: WEB_SEARCH_SKILL },
        _count: { _all: true },
      }),
    );
    for (const r of rows) out.set(r.agentStepId, r._count._all);
    return out;
  }

  /**
   * Cost and prompt-cache numbers for one run, for the run page: the
   * run's totals (the same figure as the runs list's cost), the input
   * split uncached / cache write / cache read, the cache hit share, LLM
   * calls, web searches, cost per merged PR, and the same per step and
   * per agent. Formulas in run-cost.ts.
   */
  async cost(runId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const orgId = t.organizationId;
    const run = await this.get(runId, projectSlug);
    const [steps, stepUsage, changesets, repo] = await Promise.all([
      this.prisma.withTenant(orgId, (tx) =>
        tx.agentStep.findMany({
          where: { organizationId: orgId, workflowRun: { dailyRunId: run.id } },
          orderBy: { startedAt: 'asc' },
          select: { id: true, agentKind: true, status: true, input: true },
        }),
      ),
      this.prisma.withTenant(orgId, (tx) =>
        tx.llmInvocation.groupBy({
          by: ['agentStepId'],
          where: { organizationId: orgId, runId: run.id },
          _sum: USAGE_SUM,
          _count: { _all: true },
        }),
      ),
      this.prisma.withTenant(orgId, (tx) =>
        tx.changeset.findMany({
          where: { dailyRunId: run.id, organizationId: orgId },
          select: { status: true, prNumber: true, prUrl: true },
        }),
      ),
      this.prisma.withTenant(orgId, (tx) =>
        tx.connectedRepo.findFirst({ where: { projectId: run.projectId }, select: REPO_SELECT }),
      ),
    ]);
    const searches = await this.webSearchesByStep(
      orgId,
      steps.map((s) => s.id),
    );
    const usageByStep = new Map<string, UsageTotals>();
    let total: UsageTotals = ZERO_USAGE;
    for (const g of stepUsage) {
      const u = usageFromGroup(g);
      total = {
        usd: total.usd + u.usd,
        calls: total.calls + u.calls,
        inputTokens: total.inputTokens + u.inputTokens,
        cacheWriteTokens: total.cacheWriteTokens + u.cacheWriteTokens,
        cacheReadTokens: total.cacheReadTokens + u.cacheReadTokens,
        outputTokens: total.outputTokens + u.outputTokens,
      };
      usageByStep.set(g.agentStepId ?? 'unknown', u);
    }
    const prStates = await this.prStates(
      orgId,
      repo && !repo.disabledAt ? repo : null,
      changesets.filter((c) => c.prUrl).map((c) => c.prNumber ?? 0),
    );
    const totalSearches = [...searches.values()].reduce((a, b) => a + b, 0);
    const breakdown = costByStep(steps, usageByStep, searches);
    return {
      runId: run.id,
      ...costSummary(total, { webSearches: totalSearches, mergedPrs: mergedPrsOf(changesets, prStates) }),
      steps: breakdown.steps,
      agents: breakdown.agents,
    };
  }

  /**
   * Efficiency over the last N runs that ended (done, failed or
   * cancelled), newest first: average cost per run, cost per merged PR
   * and cache hit share, as ratios of sums (run-cost.ts). For one
   * project, or the whole org when `projectSlug` is omitted.
   */
  async efficiency(opts: { projectSlug?: string; last?: number } = {}) {
    const t = this.tenant.require();
    const orgId = t.organizationId;
    const last = clampInt(opts.last, EFFICIENCY_DEFAULT_RUNS, 1, EFFICIENCY_MAX_RUNS);
    let projectId: string | undefined;
    if (opts.projectSlug !== undefined) {
      const project = await this.prisma.withTenant(orgId, (tx) =>
        tx.project.findFirst({ where: { slug: opts.projectSlug, organizationId: orgId }, select: { id: true } }),
      );
      if (!project) throw new NotFoundError();
      projectId = project.id;
    }
    const runs = await this.prisma.withTenant(orgId, (tx) =>
      tx.dailyRun.findMany({
        where: {
          organizationId: orgId,
          ...(projectId ? { projectId } : {}),
          status: { in: ['done', 'failed', 'cancelled'] },
        },
        orderBy: { scheduledAt: 'desc' },
        take: last,
        select: {
          id: true,
          projectId: true,
          scheduledAt: true,
          changesets: { select: { status: true, prNumber: true, prUrl: true } },
          workflowRuns: { select: { steps: { select: { id: true } } } },
          project: { select: { connectedRepo: { select: REPO_SELECT } } },
        },
      }),
    );
    const stepRun = new Map<string, string>();
    for (const r of runs) for (const w of r.workflowRuns) for (const st of w.steps) stepRun.set(st.id, r.id);
    const [usageRows, searchesByStep] = await Promise.all([
      this.prisma.withTenant(orgId, (tx) =>
        usageByRun(
          tx,
          orgId,
          runs.map((r) => r.id),
        ),
      ),
      this.webSearchesByStep(orgId, [...stepRun.keys()]),
    ]);
    const usage = new Map<string, UsageTotals>();
    for (const g of usageRows) if (g.runId) usage.set(g.runId, usageFromGroup(g));
    const searchesByRun = new Map<string, number>();
    for (const [stepId, n] of searchesByStep) {
      const runId = stepRun.get(stepId);
      if (runId) searchesByRun.set(runId, (searchesByRun.get(runId) ?? 0) + n);
    }
    // One batch PR-state lookup per project (cached for a minute).
    const statesByProject = new Map<string, Map<number, PullRequestState>>();
    for (const projectRuns of groupBy(runs, (r) => r.projectId).values()) {
      const repo = projectRuns[0]!.project.connectedRepo;
      const numbers = projectRuns.flatMap((r) => r.changesets.filter((c) => c.prUrl).map((c) => c.prNumber ?? 0));
      statesByProject.set(
        projectRuns[0]!.projectId,
        await this.prStates(orgId, repo && !repo.disabledAt ? repo : null, numbers),
      );
    }
    const summary = efficiencySummary(
      runs.map((r) => ({
        usage: usage.get(r.id) ?? ZERO_USAGE,
        webSearches: searchesByRun.get(r.id) ?? 0,
        mergedPrs: mergedPrsOf(r.changesets, statesByProject.get(r.projectId) ?? new Map()),
      })),
    );
    return {
      ...summary,
      requested: last,
      since: runs.length > 0 ? runs[runs.length - 1]!.scheduledAt.toISOString() : null,
    };
  }

  async cancel(runId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const run = await this.get(runId, projectSlug);
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.dailyRun.update({
        where: { id: run.id, organizationId: t.organizationId },
        data: { status: 'cancelled', finishedAt: new Date() },
      }),
    );
    await this.eventlogSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: run.projectId,
      dailyRunId: runId,
      type: 'RUN_CANCELLED',
      actor: { kind: 'user', id: t.userId },
    });

    // V1.3: tell every runner to abort in-flight steps for this run, and
    // every orchestrator to drop queued dispatches. Best-effort fire and
    // forget — the DB status flip above is the source of truth, the
    // pubsub is just the fast path.
    const cancelMsg: RunCancelMessage = {
      organizationId: t.organizationId,
      runId,
      reason: `cancelled by user ${t.userId}`,
    };
    await this.eventlogSvc
      .pubsubHandle()
      .publish(RUN_CANCEL_CHANNEL, cancelMsg)
      .catch(() => {
        /* the DB flip already persisted; runners will pick up at next heartbeat sweep */
      });

    // Run-terminal workspace cleanup — the per-run /var/mergecrew/work/<runId>/
    // tree is no longer needed once the run is cancelled. Fire-and-forget;
    // the runner consumes from this queue and rms best-effort.
    await this.queue
      .get('runner.workspace-cleanup')
      .add('cleanup', { runId }, { removeOnComplete: 1000, removeOnFail: 1000 })
      .catch(() => {
        /* the cleanup is a disk-only optimization; missing it leaks until next sweep */
      });

    // Runs started together with it ("Run now" with several tasks) that
    // haven't started yet: cancelling one run stops the batch.
    const waiting = await this.cancelWaitingBatchRuns(t.organizationId, run);

    void this.telemetry.emit(t.organizationId, 'run.completed', { status: 'cancelled' });
    return { cancelled: true, ...(waiting.length > 0 ? { cancelledWaitingRunIds: waiting } : {}) };
  }

  private async cancelWaitingBatchRuns(
    organizationId: string,
    run: { id: string; projectId: string; metadata: unknown },
  ): Promise<string[]> {
    const batch = runBatchOf(run.metadata);
    if (!batch) return [];
    const waiting = await this.prisma.withTenant(organizationId, (tx) =>
      tx.dailyRun.findMany({
        where: {
          organizationId,
          projectId: run.projectId,
          status: 'pending',
          id: { not: run.id },
          metadata: { path: ['batch', 'id'], equals: batch.id },
        },
        select: { id: true, metadata: true },
      }),
    );
    const out: string[] = [];
    for (const w of waiting) {
      const flipped = await this.prisma.withTenant(organizationId, (tx) =>
        tx.dailyRun.updateMany({
          where: { id: w.id, organizationId, status: 'pending' },
          data: {
            status: 'cancelled',
            finishedAt: new Date(),
            metadata: { ...((w.metadata ?? {}) as Record<string, unknown>), cancelReason: 'batch_cancelled' },
          },
        }),
      );
      if (flipped.count === 0) continue;
      out.push(w.id);
      await this.eventlogSvc.eventlog.emit({
        organizationId,
        projectId: run.projectId,
        dailyRunId: w.id,
        type: 'RUN_CANCELLED',
        actor: { kind: 'system' },
        payload: { reason: 'batch_cancelled' },
      });
    }
    return out;
  }

  async timeline(runId: string, afterEventId?: string, projectSlug?: string) {
    const t = this.tenant.require();
    const run = await this.get(runId, projectSlug);
    return this.eventlogSvc.eventlog.replayRun(t.organizationId, run.id, afterEventId);
  }

  /**
   * Per-run network summary (#576). Aggregates the `egress_events` rows
   * the runner emits for every allow/deny decision into one row per host
   * so the run-detail "Network" section can render a compact list.
   *
   * Returned `mode` is the strictest mode across the run's events: any
   * 'enforced' entry means *some* layer actually dropped traffic; if
   * every entry is 'audit' the UI shows the would-have-been-blocked
   * chip.
   */
  async networkSummary(runId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const run = await this.get(runId, projectSlug);
    const events = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.egressEvent.findMany({
        where: { dailyRunId: run.id, organizationId: t.organizationId },
        orderBy: { occurredAt: 'asc' },
      }),
    );
    const hosts = new Map<
      string,
      {
        host: string;
        attempts: number;
        allowed: number;
        blocked: number;
        firstSeen: string;
        lastSeen: string;
        reasons: Set<string>;
        sources: Set<string>;
        origins: Set<string>;
        modes: Set<string>;
      }
    >();
    let anyEnforced = false;
    let anyAudit = false;
    for (const e of events) {
      const key = e.host;
      let row = hosts.get(key);
      if (!row) {
        row = {
          host: key,
          attempts: 0,
          allowed: 0,
          blocked: 0,
          firstSeen: e.occurredAt.toISOString(),
          lastSeen: e.occurredAt.toISOString(),
          reasons: new Set<string>(),
          sources: new Set<string>(),
          origins: new Set<string>(),
          modes: new Set<string>(),
        };
        hosts.set(key, row);
      }
      row.attempts += 1;
      if (e.decision === 'blocked') row.blocked += 1;
      else row.allowed += 1;
      row.reasons.add(e.reason);
      row.sources.add(e.source);
      if (e.origin) row.origins.add(e.origin);
      row.modes.add(e.mode);
      row.lastSeen = e.occurredAt.toISOString();
      if (e.mode === 'enforced') anyEnforced = true;
      if (e.mode === 'audit') anyAudit = true;
    }
    const items = Array.from(hosts.values())
      .map((r) => ({
        host: r.host,
        attempts: r.attempts,
        allowed: r.allowed,
        blocked: r.blocked,
        firstSeen: r.firstSeen,
        lastSeen: r.lastSeen,
        reasons: Array.from(r.reasons),
        sources: Array.from(r.sources),
        origins: Array.from(r.origins),
        modes: Array.from(r.modes),
      }))
      // Blocked hosts first; then by attempts desc; then by host.
      .sort((a, b) => {
        if (a.blocked !== b.blocked) return b.blocked - a.blocked;
        if (a.attempts !== b.attempts) return b.attempts - a.attempts;
        return a.host.localeCompare(b.host);
      });
    // Enforcement mode for the whole run: prefer 'enforced' if anything
    // actually dropped; otherwise 'audit' if anyAudit; otherwise null
    // (no events captured at all).
    const mode: 'enforced' | 'audit' | null = anyEnforced ? 'enforced' : anyAudit ? 'audit' : null;
    const totals = items.reduce(
      (acc, r) => {
        acc.attempts += r.attempts;
        acc.allowed += r.allowed;
        acc.blocked += r.blocked;
        return acc;
      },
      { attempts: 0, allowed: 0, blocked: 0 },
    );
    return { runId, projectId: run.projectId, mode, totals, items };
  }

  /**
   * Returns the run as a tree of workflows → agent steps → (model turns + tool calls).
   * Used by the run-detail page to show what the agents actually did.
   */
  async detail(runId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const run = await this.get(runId, projectSlug);

    const workflows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.workflowRun.findMany({
        where: { dailyRunId: run.id, organizationId: t.organizationId },
        orderBy: { startedAt: 'asc' },
      }),
    );
    const wfIds = workflows.map((w) => w.id);
    const steps = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.agentStep.findMany({
        where: { workflowRunId: { in: wfIds } },
        orderBy: { startedAt: 'asc' },
      }),
    );
    const stepIds = steps.map((s) => s.id);
    const [turns, tools, intent] = await Promise.all([
      this.prisma.withTenant(t.organizationId, (tx) =>
        tx.modelTurn.findMany({
          where: { agentStepId: { in: stepIds } },
          orderBy: [{ agentStepId: 'asc' }, { sequence: 'asc' }],
        }),
      ),
      this.prisma.withTenant(t.organizationId, (tx) =>
        tx.toolCall.findMany({
          where: { agentStepId: { in: stepIds } },
          orderBy: [{ agentStepId: 'asc' }, { sequence: 'asc' }],
        }),
      ),
      // The task this run picked up, so the run page can say what it was for.
      this.prisma.withTenant(t.organizationId, (tx) =>
        tx.intentInboxItem.findFirst({
          where: { pickedUpRunId: run.id, organizationId: t.organizationId },
          orderBy: { createdAt: 'asc' },
          select: { id: true, body: true, sourceKey: true, issueUrl: true, createdAt: true },
        }),
      ),
    ]);

    const turnsByStep = new Map<string, typeof turns>();
    for (const tn of turns) {
      const arr = turnsByStep.get(tn.agentStepId) ?? [];
      arr.push(tn);
      turnsByStep.set(tn.agentStepId, arr);
    }
    const toolsByStep = new Map<string, typeof tools>();
    for (const tc of tools) {
      const arr = toolsByStep.get(tc.agentStepId) ?? [];
      arr.push(tc);
      toolsByStep.set(tc.agentStepId, arr);
    }
    const stepsByWf = new Map<string, typeof steps>();
    for (const s of steps) {
      const arr = stepsByWf.get(s.workflowRunId) ?? [];
      arr.push(s);
      stepsByWf.set(s.workflowRunId, arr);
    }

    return {
      run,
      intent: intent ?? null,
      workflows: workflows.map((w) => ({
        ...w,
        agentSteps: (stepsByWf.get(w.id) ?? []).map((s) => ({
          ...s,
          totalUsdEstimate: Number(s.totalUsdEstimate),
          modelTurns: (turnsByStep.get(s.id) ?? []).map((t) => ({
            ...t,
            usdEstimate: Number(t.usdEstimate),
          })),
          toolCalls: toolsByStep.get(s.id) ?? [],
        })),
      })),
    };
  }
}
