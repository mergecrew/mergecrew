import { Injectable } from '@nestjs/common';
import { NotFoundError } from '@mergecrew/domain';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';

/**
 * Project "Live" page (#957): one compact snapshot of what the agents are
 * doing right now, plus a trimmed event shape shared with the live SSE
 * stream. Everything here is read-only and scoped to the tenant org and
 * the URL's project.
 */

export const ACTIVE_RUN_STATUSES = ['pending', 'running', 'paused_rate_limit', 'paused_gate'] as const;
const FINISHED_RUN_STATUSES = ['done', 'failed', 'cancelled'] as const;

/** Most lanes the page will draw; more active runs than this is unusual. */
const MAX_ACTIVE = 20;
const RECENT_FINISHED = 5;
const QUEUED_SHOWN = 5;

/**
 * Event types the Live page reacts to. Everything else (SLO changes,
 * digests, promote runs...) stays off the wire.
 */
export const LIVE_EVENT_TYPES = new Set<string>([
  'RUN_STARTED',
  'RUN_PAUSED_RATE_LIMIT',
  'RUN_PAUSED_GATE',
  'RUN_PAUSED_BUDGET',
  'RUN_RESUMED',
  'RUN_COMPLETED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'WORKFLOW_STARTED',
  'WORKFLOW_COMPLETED',
  'AGENT_STEP_STARTED',
  'AGENT_STEP_COMPLETED',
  'AGENT_STEP_FAILED',
  'AGENT_STEP_RECOVERED',
  'AGENT_STEP_SKIPPED',
  'AGENT_TOOL_CALL',
  'SANDBOX_STARTED',
  'PLAN_PROPOSED',
  'PLANNER_DIRECTIONS_PROPOSED',
  'REVIEW_APPROVED',
  'REVIEW_CHANGES_REQUESTED',
  'REVIEW_LOOP_EXHAUSTED',
  'CHANGESET_OPENED',
  'CHANGESET_DEV_DEPLOYED',
  'GATE_REACHED',
  'BRANCH_UPDATE_STARTED',
  'BRANCH_UPDATE_PUSHED',
  'BRANCH_UPDATE_GAVE_UP',
]);

/**
 * Trimmed timeline event for the Live page. Plan text, reviewer notes
 * and other large payloads are dropped: the page only needs who did
 * what, a one-line brief and the PR link.
 */
export interface LiveEvent {
  id: string;
  runId: string;
  type: string;
  at: string;
  stepId: string | null;
  agentKind: string | null;
  p: {
    agentRef?: string;
    name?: string;
    brief?: string;
    isError?: boolean;
    workflowId?: string;
    prNumber?: number;
    prUrl?: string;
    reason?: string;
  };
}

interface EventLike {
  id?: unknown;
  eventId?: unknown;
  dailyRunId?: unknown;
  type?: unknown;
  occurredAt?: unknown;
  agentStepId?: unknown;
  actor?: unknown;
  payload?: unknown;
}

function str(v: unknown, max = 160): string | undefined {
  if (typeof v !== 'string' || v.length === 0) return undefined;
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

/**
 * Map a persisted timeline row or a pubsub message to the Live shape, or
 * null when the page doesn't need it (unknown type, no run).
 */
export function toLiveEvent(e: EventLike): LiveEvent | null {
  const type = typeof e.type === 'string' ? e.type : '';
  if (!LIVE_EVENT_TYPES.has(type)) return null;
  const runId = typeof e.dailyRunId === 'string' ? e.dailyRunId : null;
  if (!runId) return null;
  // Rows carry the uuid in `eventId` (the PK is a bigint); pubsub
  // messages carry it in `id`.
  const id = typeof e.eventId === 'string' ? e.eventId : typeof e.id === 'string' ? e.id : null;
  if (!id) return null;
  const at =
    e.occurredAt instanceof Date
      ? e.occurredAt.toISOString()
      : typeof e.occurredAt === 'string'
        ? e.occurredAt
        : new Date().toISOString();
  const actor = (e.actor ?? {}) as { agentKind?: unknown };
  const payload = (e.payload ?? {}) as Record<string, unknown>;
  const p: LiveEvent['p'] = {};
  const agentRef = str(payload.agentRef, 80);
  if (agentRef) p.agentRef = agentRef;
  if (type === 'AGENT_TOOL_CALL') {
    const name = str(payload.name, 80);
    if (name) p.name = name;
    const brief = str(payload.brief);
    if (brief) p.brief = brief;
    if (payload.isError === true) p.isError = true;
  }
  const workflowId = str(payload.workflowId, 80);
  if (workflowId) p.workflowId = workflowId;
  if (typeof payload.prNumber === 'number') p.prNumber = payload.prNumber;
  const prUrl = str(payload.prUrl, 300);
  if (prUrl && /^https:\/\//.test(prUrl)) p.prUrl = prUrl;
  if (/FAILED|PAUSED|SKIPPED|CANCELLED|EXHAUSTED|GAVE_UP/.test(type)) {
    const reason = str(payload.reason);
    if (reason) p.reason = reason;
  }
  return {
    id,
    runId,
    type,
    at,
    stepId: typeof e.agentStepId === 'string' ? e.agentStepId : null,
    agentKind: str(actor.agentKind, 40) ?? null,
    p,
  };
}

/**
 * The task a run is working on, in one line: the queued task it picked up
 * (minus a leading `[budget-profile]` tag), else its first PR title.
 */
export function runTitle(
  intentBodies: Array<{ body: string }>,
  changesets: Array<{ title: string | null }>,
  taskTitle?: string | null,
): string | null {
  const task = taskTitle?.trim();
  if (task) return task.length > 200 ? `${task.slice(0, 199)}…` : task;
  const body = intentBodies[0]?.body;
  if (body) {
    const line = body
      .replace(/^\s*\[[a-z0-9_-]+\]\s*/i, '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (line) return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  }
  const cs = changesets.find((c) => c.title)?.title;
  return cs ? (cs.length > 200 ? `${cs.slice(0, 199)}…` : cs) : null;
}

function startOfUtcDay(d: Date): Date {
  const r = new Date(d);
  r.setUTCHours(0, 0, 0, 0);
  return r;
}

/**
 * Per-step columns the Live page shows timings from. `input` is the
 * small `{ agentRef, workflowRunId }` object the orchestrator writes when
 * it creates the step; outputs and transcripts are never selected.
 */
const STEP_SELECT = {
  id: true,
  agentKind: true,
  graphNodeKey: true,
  input: true,
  status: true,
  startedAt: true,
  finishedAt: true,
  totalUsdEstimate: true,
} as const;

const RUN_INCLUDE = {
  workflowRuns: { select: { steps: { select: STEP_SELECT } } },
  changesets: {
    select: { title: true, prUrl: true, prNumber: true },
    orderBy: { createdAt: 'asc' as const },
  },
  intentsPicked: {
    select: { body: true, issueUrl: true, issueNumber: true },
    orderBy: { createdAt: 'asc' as const },
    take: 1,
  },
};

/** The GitHub issue a task came from, for the Live page (https github.com links only). */
export function liveIssue(
  intent: { issueUrl?: string | null; issueNumber?: number | null } | undefined,
): { url: string; number: number | null } | null {
  const url = intent?.issueUrl;
  if (!url || !/^https:\/\/github\.com\/[^\s]+\/issues\/\d+$/.test(url)) return null;
  return { url, number: intent?.issueNumber ?? null };
}

type StepRow = {
  id?: string;
  agentKind?: string;
  graphNodeKey?: string | null;
  input?: unknown;
  status?: string;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  totalUsdEstimate: unknown;
};

/** One agent step of a run, for per-agent timings on the Live page. */
export interface LiveStep {
  id: string;
  /** The lifecycle agent ref (the graph node), e.g. `coder` or `security_reviewer`. */
  ref: string;
  kind: string;
  /** 1-based: this is the agent's Nth step in the run (review loops, retries). */
  attempt: number;
  /** pending | running | paused_gate | paused_rate_limit | done | failed | cancelled | skipped */
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  usd: number;
}

/** Most steps listed per run; a runaway review loop keeps its latest ones. */
const MAX_STEPS_PER_RUN = 60;

/**
 * A run's agent steps, oldest first (not-started steps last), with the
 * agent ref each one ran as and its attempt number. Steps that a
 * `runWhen` condition skipped are stored as `done`; `skipped` holds
 * their ids so they read as skipped.
 */
export function liveSteps(
  workflowRuns: Array<{ steps: StepRow[] }>,
  skipped: ReadonlySet<string>,
): LiveStep[] {
  const rows = workflowRuns
    .flatMap((w) => w.steps)
    .filter((s): s is StepRow & { id: string } => typeof s.id === 'string');
  const t = (d: Date | null | undefined) => (d ? d.getTime() : Number.POSITIVE_INFINITY);
  const ordered = rows
    .map((s, i) => ({ s, i }))
    .sort((a, b) => t(a.s.startedAt) - t(b.s.startedAt) || a.i - b.i)
    .map((x) => x.s);
  const seen = new Map<string, number>();
  const out = ordered.map((s): LiveStep => {
    const inputRef = (s.input as { agentRef?: unknown } | null | undefined)?.agentRef;
    const ref =
      (typeof inputRef === 'string' && inputRef) || s.graphNodeKey || s.agentKind || 'agent';
    const attempt = (seen.get(ref) ?? 0) + 1;
    seen.set(ref, attempt);
    return {
      id: s.id,
      ref,
      kind: s.agentKind ?? ref,
      attempt,
      status: skipped.has(s.id) ? 'skipped' : (s.status ?? 'pending'),
      startedAt: s.startedAt?.toISOString() ?? null,
      finishedAt: s.finishedAt?.toISOString() ?? null,
      usd: Number(s.totalUsdEstimate ?? 0),
    };
  });
  return out.length > MAX_STEPS_PER_RUN ? out.slice(-MAX_STEPS_PER_RUN) : out;
}

type RunRow = {
  id: string;
  status: string;
  scheduledAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  metadata: unknown;
  taskTitle?: string | null;
  workflowRuns: Array<{ steps: StepRow[] }>;
  changesets: Array<{ title: string | null; prUrl: string | null; prNumber: number | null }>;
  intentsPicked: Array<{ body: string; issueUrl?: string | null; issueNumber?: number | null }>;
};

function runSummary(r: RunRow, skipped: ReadonlySet<string> = new Set()) {
  const pr = r.changesets.find((c) => c.prUrl);
  return {
    id: r.id,
    status: r.status,
    scheduledAt: r.scheduledAt.toISOString(),
    startedAt: r.startedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
    trigger: (r.metadata as { manual?: boolean } | null)?.manual ? 'manual' : 'scheduled',
    title: runTitle(r.intentsPicked, r.changesets, r.taskTitle),
    totalUsd: r.workflowRuns.reduce(
      (sum, w) => sum + w.steps.reduce((s, st) => s + Number(st.totalUsdEstimate ?? 0), 0),
      0,
    ),
    pr: pr?.prUrl ? { url: pr.prUrl, number: pr.prNumber ?? null, title: pr.title ?? null } : null,
    issue: liveIssue(r.intentsPicked[0]),
    steps: liveSteps(r.workflowRuns, skipped),
  };
}

@Injectable()
export class LiveService {
  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
  ) {}

  /** The project, proven to belong to the tenant org. 404 otherwise. */
  async project(projectSlug: string) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({
        where: { slug: projectSlug, organizationId: t.organizationId, deletedAt: null },
        select: { id: true, organizationId: true, runsPausedAt: true },
      }),
    );
    if (!project) throw new NotFoundError();
    return project;
  }

  async snapshot(projectSlug: string) {
    const t = this.tenant.require();
    const project = await this.project(projectSlug);
    const orgId = t.organizationId;
    const scope = { projectId: project.id, organizationId: orgId };

    // Sequential: one query at a time on the transaction's client. pg
    // warns about a second query while one is in flight, and pg 9 rejects
    // it (#902).
    const { active, recent, skippedRows, queued, queuedTotal, schedule, org, spend } =
      await this.prisma.withTenant(orgId, async (tx) => {
        const active = await tx.dailyRun.findMany({
          where: { ...scope, status: { in: [...ACTIVE_RUN_STATUSES] } },
          orderBy: { scheduledAt: 'asc' },
          take: MAX_ACTIVE,
          include: RUN_INCLUDE,
        });
        const recent = await tx.dailyRun.findMany({
          where: { ...scope, status: { in: [...FINISHED_RUN_STATUSES] } },
          orderBy: { scheduledAt: 'desc' },
          take: RECENT_FINISHED,
          include: RUN_INCLUDE,
        });
        const runIds = [...active, ...recent].map((r) => r.id);
        return {
          active,
          recent,
          // Which steps a `runWhen` condition skipped: one indexed lookup
          // for every listed run, a handful of rows at most.
          skippedRows:
            runIds.length === 0
              ? []
              : await tx.timelineEvent.findMany({
                  where: {
                    organizationId: orgId,
                    dailyRunId: { in: runIds },
                    type: 'AGENT_STEP_SKIPPED',
                  },
                  select: { agentStepId: true },
                  take: 500,
                }),
          queued: await tx.intentInboxItem.findMany({
          where: { ...scope, status: 'queued' },
          orderBy: { createdAt: 'asc' },
          take: QUEUED_SHOWN,
          select: { id: true, body: true, createdAt: true, issueUrl: true, issueNumber: true },
        }),
        queuedTotal: await tx.intentInboxItem.count({ where: { ...scope, status: 'queued' } }),
        schedule: await tx.schedule.findUnique({ where: { projectId: project.id } }),
        org: await tx.organization.findUnique({
          where: { id: orgId },
          select: { dailyBudgetUsd: true, runsPausedAt: true },
        }),
        // Same window and source the runner enforces the daily cap with.
        spend: await tx.llmInvocation.aggregate({
          where: { organizationId: orgId, occurredAt: { gte: startOfUtcDay(new Date()) } },
          _sum: { usdEstimate: true },
        }),
        };
      });
    const skipped = new Set(
      (skippedRows as Array<{ agentStepId: string | null }>)
        .map((e) => e.agentStepId)
        .filter((id): id is string => typeof id === 'string'),
    );

    const activeIds = (active as RunRow[]).map((r) => r.id);
    const events = activeIds.length > 0 ? await this.activeEvents(orgId, activeIds) : [];

    return {
      generatedAt: new Date().toISOString(),
      active: (active as RunRow[]).map((r) => ({
        ...runSummary(r, skipped),
        events: events.filter((e) => e.runId === r.id),
      })),
      recent: (recent as RunRow[]).map((r) => runSummary(r, skipped)),
      queued: {
        total: queuedTotal,
        items: queued.map((q) => ({
          id: q.id,
          title: runTitle([q], []) ?? 'Untitled task',
          createdAt: q.createdAt.toISOString(),
          issue: liveIssue(q),
        })),
      },
      spend: {
        todayUsd: Number(spend._sum.usdEstimate ?? 0),
        dailyCapUsd: org?.dailyBudgetUsd == null ? null : Number(org.dailyBudgetUsd),
      },
      schedule: schedule
        ? {
            enabled: schedule.enabled,
            cron: schedule.cron,
            timezone: schedule.timezone,
            nextFireAt: schedule.nextFireAt?.toISOString() ?? null,
          }
        : null,
      paused: Boolean(project.runsPausedAt || org?.runsPausedAt),
    };
  }

  /**
   * The event tail each active lane needs: every step-level event (a few
   * dozen per run) plus only the latest tool call per run, since a long
   * run has thousands of those and the page shows just the newest.
   */
  private async activeEvents(orgId: string, runIds: string[]): Promise<LiveEvent[]> {
    const types = [...LIVE_EVENT_TYPES].filter((x) => x !== 'AGENT_TOOL_CALL');
    // Sequential on the one transaction client (#902); the run list is
    // capped at MAX_ACTIVE, so this is a handful of indexed lookups.
    const { steps, lastTools } = await this.prisma.withTenant(orgId, async (tx) => {
      const steps = await tx.timelineEvent.findMany({
        where: { organizationId: orgId, dailyRunId: { in: runIds }, type: { in: types } },
        orderBy: { id: 'asc' },
        take: 2000,
      });
      const lastTools = [];
      for (const runId of runIds) {
        lastTools.push(
          await tx.timelineEvent.findFirst({
            where: { organizationId: orgId, dailyRunId: runId, type: 'AGENT_TOOL_CALL' },
            orderBy: { id: 'desc' },
          }),
        );
      }
      return { steps, lastTools };
    });
    const rows = [...steps, ...lastTools.filter((r): r is NonNullable<typeof r> => r != null)];
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return rows.map((r) => toLiveEvent(r)).filter((e): e is LiveEvent => e != null);
  }
}
