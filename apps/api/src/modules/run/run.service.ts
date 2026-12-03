import { Injectable } from '@nestjs/common';
import {
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  NotFoundError,
  ValidationError,
  runTaskColumns,
} from '@mergecrew/domain';
import { RUN_CANCEL_CHANNEL, type RunCancelMessage } from '@mergecrew/eventlog';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { QueueService } from '../../common/queue.service.js';
import { EventlogService } from '../../common/eventlog.service.js';
import { TelemetryService } from '../../common/telemetry.service.js';
import { isTrustedOrgId } from '../../common/trusted-orgs.js';
import { getGitHubAppCredentials, pullRequestStateOf, type PullRequestState } from '@mergecrew/adapters-vcs';
import { effectiveBaseBranch, type Prisma } from '@mergecrew/db';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { spendByRunUsd, startOfUtcMonth, sumSpendUsd } from '../../common/spend.js';
import {
  durationMs,
  linkedIssue,
  runAgents,
  runGoal,
  runOutcome,
  runPrs,
  runTitle,
} from './run-list.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

const PR_STATE_TTL_MS = 60_000;
const PR_STATE_TIMEOUT_MS = 2_500;
const PR_STATE_CACHE = new Map<string, { at: number; states: Map<number, PullRequestState> }>();

/** Tests only: forget cached PR states. */
export function clearPrStateCache(): void {
  PR_STATE_CACHE.clear();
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
                  select: { agentKind: true, status: true, failureReason: true, startedAt: true },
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
    const [spend, planGoals, summary] = await Promise.all([
      this.prisma.withTenant(orgId, (tx) => spendByRunUsd(tx, orgId, ids)),
      this.planGoals(orgId, needPlan),
      this.summary(orgId, project.id),
    ]);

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
        totalUsdEstimate: spend.get(run.id) ?? 0,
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
   * Enqueue a "Run now" event for the orchestrator.
   *
   * Preconditions checked here (rather than letting orchestrator silently
   * skip): the project must have a connected repo and a dev deploy target.
   * #229 lets the onboarding wizard finish without these — but the run
   * surfaces (this and the cron scheduler) stay disabled until the
   * operator wires them up, so we return a clear ValidationError instead
   * of a vague 500 / dropped job.
   */
  async runNow(projectSlug: string, opts: { intentId?: string } = {}) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({
        where: { slug: projectSlug, organizationId: t.organizationId },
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
    // Operator kill switch (#625). Org-scope pause beats project-scope —
    // it would still be blocked at the orchestrator's defensive check
    // either way, but raising here keeps the error close to the click
    // and shows the reason in the UI tooltip.
    if (project.organization.runsPausedAt) {
      throw new ValidationError(
        `runs paused org-wide${
          project.organization.runsPauseReason ? `: ${project.organization.runsPauseReason}` : ''
        }`,
      );
    }
    if (project.runsPausedAt) {
      throw new ValidationError(
        `runs paused for this project${project.runsPauseReason ? `: ${project.runsPauseReason}` : ''}`,
      );
    }
    // Per-org runner profile gate (V2.af / ADR-0008, V2.ag / #786).
    // The orchestrator also fails closed for unsupported kinds, but
    // rejecting at the API keeps the error close to the click and
    // avoids a one-step run landing in `failed` with no obvious
    // explanation. `instance_builtin`, `agent`, and `fargate_byo`
    // have working consumers; `github_actions` (#772) is planned.
    const profile = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.runnerProfile.findUnique({
        where: { organizationId: t.organizationId },
        select: { kind: true },
      }),
    );
    const profileKind = profile?.kind ?? 'none';
    // The orchestrator re-checks this at dispatch; rejecting here keeps
    // the error close to the click (ADR-0006, trust keyed on org UUID).
    if (profileKind === 'instance_builtin' && !isTrustedOrgId(t.organizationId)) {
      throw new ValidationError(
        'this org is not trusted for the built-in runner — configure a runner profile from Settings → Runner',
      );
    }
    const supportedKinds = new Set([
      'instance_builtin',
      'agent',
      'fargate_byo',
      'github_actions',
    ]);
    if (!supportedKinds.has(profileKind)) {
      throw new ValidationError(
        profileKind === 'none'
          ? 'configure a runner profile from Settings → Runner before starting runs'
          : `runner profile '${profileKind}' is not yet supported`,
      );
    }
    if (!project.connectedRepo) {
      throw new ValidationError(
        'project is paused — connect a GitHub repo from Settings → Integrations to enable runs',
      );
    }
    const hasDevTarget = project.deployTargets.some((dt) => dt.kind === 'dev');
    if (!hasDevTarget) {
      throw new ValidationError(
        'project is paused — add a dev deploy target from Settings → Deploy targets to enable runs',
      );
    }
    // Lifecycle precondition (#252). The orchestrator's run.due handler
    // also bails when no lifecycle exists; rejecting at the API instead
    // gives a clear error to the operator rather than a silent skip.
    const hasLifecycle = await this.prisma.withTenant(t.organizationId, async (tx) => {
      const lc = await tx.lifecycle.findFirst({
        where: { projectId: project.id },
        select: { id: true },
      });
      return lc !== null;
    });
    if (!hasLifecycle) {
      throw new ValidationError(
        'project has no lifecycle — save a mergecrew.yaml from the Lifecycle page to enable runs',
      );
    }
    // Pre-create the DailyRun row synchronously so the API can return
    // its id (#407, V2.aj). The orchestrator's run.due handler picks
    // up a row passed in via data.runId and flips it pending → running;
    // when no runId is provided (cron path) it falls back to creating
    // its own row, same as before. Lifecycle version is captured at
    // enqueue time so a mid-run YAML edit doesn't shift this run's
    // graph.
    const lifecycle = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.lifecycle.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } }),
    );
    if (!lifecycle) {
      // Re-checked under withTenant to satisfy the type narrowing; the
      // earlier hasLifecycle check uses the same scope, so this branch
      // is a defensive no-op.
      throw new ValidationError('project has no lifecycle');
    }
    // "Run now" on a task (Tasks page, onboarding, a discovery
    // direction): the run is for that task, so it's saved on the run
    // from the start and the Planner / PM claims that task rather than
    // the oldest queued one. Without an intent id the orchestrator
    // records the task the run will pick up when it starts the run.
    const task = opts.intentId ? await this.queuedTask(t.organizationId, project.id, opts.intentId) : null;
    const run = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.dailyRun.create({
        data: {
          organizationId: t.organizationId,
          projectId: project.id,
          lifecycleId: lifecycle.id,
          scheduledAt: new Date(),
          status: 'pending',
          metadata: { manual: true },
          ...(task ? runTaskColumns(task) : {}),
        },
      }),
    );
    await this.queue.get('run.due').add(
      'run.due',
      { organizationId: t.organizationId, projectId: project.id, runId: run.id, manual: true },
      { removeOnComplete: 1000, removeOnFail: 1000 },
    );
    return { queued: true, projectId: project.id, runId: run.id };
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

    void this.telemetry.emit(t.organizationId, 'run.completed', { status: 'cancelled' });
    return { cancelled: true };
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
