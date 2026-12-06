import { Prisma } from '@prisma/client';
import { withTenant, type Tx } from './client.js';

/**
 * Read access to a project's run history for the `history.*` skills
 * (#1125): full-text search over timeline events, stored tool calls and
 * changeset comments, and verbatim reads by reference.
 *
 * Every query runs inside the tenant scope (RLS on `app.org_id`) and also
 * filters on the organization and the project explicitly, so a caller
 * only ever sees its own project's history. Search uses the generated
 * `search_tsv` columns and their GIN indexes (migration
 * 20261208100000_run_history_search).
 *
 * Results are raw: callers redact secrets and cap sizes before handing
 * them to a model.
 */

export type RunHistorySource = 'events' | 'tool_calls' | 'comments';
export const RUN_HISTORY_SOURCES: readonly RunHistorySource[] = [
  'events',
  'tool_calls',
  'comments',
];

/**
 * Matches each source keeps before ranking: the most recent ones. Ranking
 * every match of a common word across a large project would read every
 * matching row; this bounds a search to a few hundred rows per source.
 */
export const RUN_HISTORY_CANDIDATES_PER_SOURCE = 200;

/** Event types left out of search: tool calls are searched in full via `tool_calls`. */
const EVENT_TYPES_NOT_SEARCHED = ['AGENT_TOOL_CALL'];

interface Scope {
  organizationId: string;
  projectId: string;
}

export interface RunHistorySearchParams extends Scope {
  /** Web-search syntax: words, "quoted phrases", `or`, `-excluded`. */
  query: string;
  sources?: readonly RunHistorySource[];
  /** Timeline event types to keep (events source only). */
  eventTypes?: readonly string[];
  /** Agent kind (e.g. `Reviewer`), for events and tool calls. */
  agentKind?: string;
  /** Tool-call skill name (tool_calls source only). */
  skill?: string;
  /** Only this run (daily run id). */
  runId?: string;
  /** Only rows at or after this time. */
  since?: Date;
  limit: number;
}

export interface RunHistoryHit {
  source: RunHistorySource;
  /** Event uuid, tool-call uuid or comment uuid. */
  id: string;
  /** Timeline event sequence (bigint id) or tool-call sequence within its step. */
  seq: string | null;
  runId: string | null;
  agentStepId: string | null;
  agentKind: string | null;
  /** Event type, tool-call skill name, or `REVIEW_COMMENT`. */
  kind: string;
  isError: boolean | null;
  occurredAt: Date;
  rank: number;
  /** Matching fragments; matched words are wrapped in `**`. */
  snippet: string;
}

export interface RunHistoryEvent {
  eventId: string;
  seq: string;
  runId: string | null;
  agentStepId: string | null;
  changesetId: string | null;
  type: string;
  actor: unknown;
  payload: unknown;
  occurredAt: Date;
}

export interface RunHistoryToolCall {
  id: string;
  runId: string;
  agentStepId: string;
  agentKind: string;
  sequence: number;
  skillName: string;
  input: unknown;
  output: unknown;
  isError: boolean;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface RunHistoryComment {
  id: string;
  changesetId: string;
  runId: string;
  parentId: string | null;
  filePath: string;
  lineRange: unknown;
  body: string;
  resolved: boolean;
  createdAt: Date;
}

export interface RunHistorySummary {
  runs: number;
  events: number;
  toolCalls: number;
  comments: number;
  firstEventAt: Date | null;
  lastEventAt: Date | null;
  eventTypes: Array<{ type: string; count: number }>;
  agentKinds: Array<{ kind: string; steps: number }>;
}

export interface RunHistoryStore {
  search(p: RunHistorySearchParams): Promise<RunHistoryHit[]>;
  /** The event and up to `before` / `after` neighbours in the same run, oldest first. */
  eventWindow(
    p: Scope & { eventId: string; before: number; after: number },
  ): Promise<{
    anchorIndex: number;
    events: RunHistoryEvent[];
    hasMoreBefore: boolean;
    hasMoreAfter: boolean;
  } | null>;
  /** A run's events in order, `offset` events in. Null when the run is not this project's. */
  runEvents(
    p: Scope & { runId: string; offset: number; limit: number },
  ): Promise<{ total: number; events: RunHistoryEvent[] } | null>;
  /** One stored tool call, by id or by agent step + sequence. */
  toolCall(
    p: Scope & ({ id: string } | { agentStepId: string; sequence: number }),
  ): Promise<RunHistoryToolCall | null>;
  /** A comment's whole thread (root first, then replies by time). */
  commentThread(p: Scope & { id: string }): Promise<RunHistoryComment[] | null>;
  describe(p: Scope): Promise<RunHistorySummary>;
}

/** Runs `fn` with the tenant set. `withTenant` in production; tests pass their own. */
export type TenantRunner = <T>(organizationId: string, fn: (tx: Tx) => Promise<T>) => Promise<T>;

const HEADLINE_OPTIONS =
  'StartSel=**, StopSel=**, MaxWords=30, MinWords=12, MaxFragments=2, FragmentDelimiter=" … "';

interface HitRow {
  source: RunHistorySource;
  id: string;
  seq: string | null;
  run_id: string | null;
  agent_step_id: string | null;
  agent_kind: string | null;
  kind: string;
  is_error: boolean | null;
  occurred_at: Date;
  rank: number;
  snippet: string | null;
}

function searchSql(p: RunHistorySearchParams): Prisma.Sql {
  const sources = new Set(p.sources?.length ? p.sources : RUN_HISTORY_SOURCES);
  // Comments have no agent kind and are not timeline events: an agent-kind,
  // event-type or skill filter leaves them out.
  if (p.agentKind || p.eventTypes?.length || p.skill) sources.delete('comments');
  if (p.skill) sources.delete('events');
  if (p.eventTypes?.length) sources.delete('tool_calls');
  const n = RUN_HISTORY_CANDIDATES_PER_SOURCE;
  // Inlined (not a CTE) so the planner sees a constant and uses the GIN index.
  const tsq = Prisma.sql`websearch_to_tsquery('english', ${p.query})`;
  const parts: Prisma.Sql[] = [];

  if (sources.has('events')) {
    const where: Prisma.Sql[] = [
      Prisma.sql`e.organization_id = ${p.organizationId}::uuid`,
      Prisma.sql`e.project_id = ${p.projectId}::uuid`,
      Prisma.sql`e.search_tsv @@ ${tsq}`,
      Prisma.sql`e.type <> ALL(${EVENT_TYPES_NOT_SEARCHED}::text[])`,
    ];
    if (p.eventTypes?.length) where.push(Prisma.sql`e.type = ANY(${[...p.eventTypes]}::text[])`);
    if (p.agentKind) where.push(Prisma.sql`e.actor->>'agentKind' = ${p.agentKind}`);
    if (p.runId) where.push(Prisma.sql`e.daily_run_id = ${p.runId}::uuid`);
    if (p.since) where.push(Prisma.sql`e.occurred_at >= ${p.since}`);
    parts.push(Prisma.sql`(
      SELECT 'events'::text AS source, e.event_id AS uid, e.id::text AS seq,
             e.daily_run_id::text AS run_id, e.agent_step_id::text AS agent_step_id,
             e.actor->>'agentKind' AS agent_kind, e.type AS kind, NULL::boolean AS is_error,
             e.occurred_at, ts_rank_cd(e.search_tsv, ${tsq}) AS rank
        FROM timeline_events e
       WHERE ${Prisma.join(where, ' AND ')}
       ORDER BY e.occurred_at DESC
       LIMIT ${n})`);
  }

  if (sources.has('tool_calls')) {
    const where: Prisma.Sql[] = [
      Prisma.sql`t.organization_id = ${p.organizationId}::uuid`,
      Prisma.sql`d.project_id = ${p.projectId}::uuid`,
      Prisma.sql`t.search_tsv @@ ${tsq}`,
    ];
    if (p.agentKind) where.push(Prisma.sql`s.agent_kind = ${p.agentKind}`);
    if (p.skill) where.push(Prisma.sql`t.skill_name = ${p.skill}`);
    if (p.runId) where.push(Prisma.sql`d.id = ${p.runId}::uuid`);
    if (p.since) where.push(Prisma.sql`t.started_at >= ${p.since}`);
    parts.push(Prisma.sql`(
      SELECT 'tool_calls'::text AS source, t.id AS uid, t.sequence::text AS seq,
             d.id::text AS run_id, s.id::text AS agent_step_id, s.agent_kind AS agent_kind,
             t.skill_name AS kind, t.is_error AS is_error, t.started_at AS occurred_at,
             ts_rank_cd(t.search_tsv, ${tsq}) AS rank
        FROM tool_calls t
        JOIN agent_steps s ON s.id = t.agent_step_id
        JOIN workflow_runs w ON w.id = s.workflow_run_id
        JOIN daily_runs d ON d.id = w.daily_run_id
       WHERE ${Prisma.join(where, ' AND ')}
       ORDER BY t.started_at DESC
       LIMIT ${n})`);
  }

  if (sources.has('comments')) {
    const where: Prisma.Sql[] = [
      Prisma.sql`c.organization_id = ${p.organizationId}::uuid`,
      Prisma.sql`cs.project_id = ${p.projectId}::uuid`,
      Prisma.sql`c.search_tsv @@ ${tsq}`,
    ];
    if (p.runId) where.push(Prisma.sql`cs.daily_run_id = ${p.runId}::uuid`);
    if (p.since) where.push(Prisma.sql`c.created_at >= ${p.since}`);
    parts.push(Prisma.sql`(
      SELECT 'comments'::text AS source, c.id AS uid, NULL::text AS seq,
             cs.daily_run_id::text AS run_id, NULL::text AS agent_step_id, NULL::text AS agent_kind,
             'REVIEW_COMMENT'::text AS kind, NULL::boolean AS is_error, c.created_at AS occurred_at,
             ts_rank_cd(c.search_tsv, ${tsq}) AS rank
        FROM changeset_comments c
        JOIN changesets cs ON cs.id = c.changeset_id
       WHERE ${Prisma.join(where, ' AND ')}
       ORDER BY c.created_at DESC
       LIMIT ${n})`);
  }

  if (parts.length === 0) return Prisma.empty;

  // Snippets are cut only for the hits returned, from the same text that
  // was indexed.
  return Prisma.sql`
    WITH top AS (
      SELECT * FROM (${Prisma.join(parts, ' UNION ALL ')}) u
       ORDER BY rank DESC, occurred_at DESC
       LIMIT ${p.limit}
    )
    SELECT top.source, top.uid::text AS id, top.seq, top.run_id, top.agent_step_id, top.agent_kind,
           top.kind, top.is_error, top.occurred_at, top.rank,
           ts_headline('english',
             CASE top.source
               WHEN 'events' THEN (SELECT history_search_text(e.type || ' ' || e.payload::text)
                                     FROM timeline_events e WHERE e.event_id = top.uid)
               WHEN 'tool_calls' THEN (SELECT history_search_text(t.skill_name || ' ' || t.input::text || ' ' || coalesce(t.output::text, ''))
                                         FROM tool_calls t WHERE t.id = top.uid)
               ELSE (SELECT history_search_text(c.file_path || ' ' || c.body)
                       FROM changeset_comments c WHERE c.id = top.uid)
             END,
             ${tsq}, ${HEADLINE_OPTIONS}) AS snippet
      FROM top
     ORDER BY top.rank DESC, top.occurred_at DESC`;
}

function toEvent(r: {
  id: bigint;
  eventId: string;
  dailyRunId: string | null;
  agentStepId: string | null;
  changesetId: string | null;
  type: string;
  actor: unknown;
  payload: unknown;
  occurredAt: Date;
}): RunHistoryEvent {
  return {
    eventId: r.eventId,
    seq: r.id.toString(),
    runId: r.dailyRunId,
    agentStepId: r.agentStepId,
    changesetId: r.changesetId,
    type: r.type,
    actor: r.actor,
    payload: r.payload,
    occurredAt: r.occurredAt,
  };
}

const EVENT_SELECT = {
  id: true,
  eventId: true,
  dailyRunId: true,
  agentStepId: true,
  changesetId: true,
  type: true,
  actor: true,
  payload: true,
  occurredAt: true,
} as const;

/** The store, with queries run through `runInTenant` (`withTenant` by default). */
export function createRunHistoryStore(runInTenant: TenantRunner = withTenant): RunHistoryStore {
  return {
    async search(p) {
      const sql = searchSql(p);
      if (sql === Prisma.empty) return [];
      const rows = await runInTenant(p.organizationId, (tx) => tx.$queryRaw<HitRow[]>(sql));
      return rows.map((r) => ({
        source: r.source,
        id: r.id,
        seq: r.seq,
        runId: r.run_id,
        agentStepId: r.agent_step_id,
        agentKind: r.agent_kind,
        kind: r.kind,
        isError: r.is_error,
        occurredAt: r.occurred_at,
        rank: Number(r.rank),
        snippet: r.snippet ?? '',
      }));
    },

    async eventWindow(p) {
      return runInTenant(p.organizationId, async (tx) => {
        const scope = { organizationId: p.organizationId, projectId: p.projectId };
        const anchor = await tx.timelineEvent.findFirst({
          where: { ...scope, eventId: p.eventId },
          select: EVENT_SELECT,
        });
        if (!anchor) return null;
        // Neighbours are the same run's events (or, for an event outside
        // any run, the project's other run-less events).
        const sameRun = { ...scope, dailyRunId: anchor.dailyRunId };
        const before = await tx.timelineEvent.findMany({
          where: { ...sameRun, id: { lt: anchor.id } },
          orderBy: { id: 'desc' },
          take: p.before + 1,
          select: EVENT_SELECT,
        });
        const after = await tx.timelineEvent.findMany({
          where: { ...sameRun, id: { gt: anchor.id } },
          orderBy: { id: 'asc' },
          take: p.after + 1,
          select: EVENT_SELECT,
        });
        const shownBefore = before.slice(0, p.before).reverse();
        return {
          anchorIndex: shownBefore.length,
          events: [...shownBefore, anchor, ...after.slice(0, p.after)].map(toEvent),
          hasMoreBefore: before.length > p.before,
          hasMoreAfter: after.length > p.after,
        };
      });
    },

    async runEvents(p) {
      return runInTenant(p.organizationId, async (tx) => {
        const run = await tx.dailyRun.findFirst({
          where: { id: p.runId, organizationId: p.organizationId, projectId: p.projectId },
          select: { id: true },
        });
        if (!run) return null;
        const where = {
          organizationId: p.organizationId,
          projectId: p.projectId,
          dailyRunId: run.id,
        };
        const total = await tx.timelineEvent.count({ where });
        const rows = await tx.timelineEvent.findMany({
          where,
          orderBy: { id: 'asc' },
          skip: p.offset,
          take: p.limit,
          select: EVENT_SELECT,
        });
        return { total, events: rows.map(toEvent) };
      });
    },

    async toolCall(p) {
      return runInTenant(p.organizationId, async (tx) => {
        const key = 'id' in p ? { id: p.id } : { agentStepId: p.agentStepId, sequence: p.sequence };
        const row = await tx.toolCall.findFirst({
          where: {
            ...key,
            organizationId: p.organizationId,
            step: { workflowRun: { dailyRun: { projectId: p.projectId } } },
          },
          select: {
            id: true,
            agentStepId: true,
            sequence: true,
            skillName: true,
            input: true,
            output: true,
            isError: true,
            startedAt: true,
            finishedAt: true,
            step: { select: { agentKind: true, workflowRun: { select: { dailyRunId: true } } } },
          },
        });
        if (!row) return null;
        return {
          id: row.id,
          runId: row.step.workflowRun.dailyRunId,
          agentStepId: row.agentStepId,
          agentKind: row.step.agentKind,
          sequence: row.sequence,
          skillName: row.skillName,
          input: row.input,
          output: row.output,
          isError: row.isError,
          startedAt: row.startedAt,
          finishedAt: row.finishedAt,
        };
      });
    },

    async commentThread(p) {
      return runInTenant(p.organizationId, async (tx) => {
        const scope = { organizationId: p.organizationId, changeset: { projectId: p.projectId } };
        const hit = await tx.changesetComment.findFirst({
          where: { ...scope, id: p.id },
          select: { id: true, parentId: true },
        });
        if (!hit) return null;
        const rootId = hit.parentId ?? hit.id;
        const rows = await tx.changesetComment.findMany({
          where: { ...scope, OR: [{ id: rootId }, { parentId: rootId }] },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            changesetId: true,
            parentId: true,
            filePath: true,
            lineRange: true,
            body: true,
            resolvedAt: true,
            createdAt: true,
            changeset: { select: { dailyRunId: true } },
          },
        });
        rows.sort((a, b) => (a.id === rootId ? -1 : b.id === rootId ? 1 : 0));
        return rows.map((r) => ({
          id: r.id,
          changesetId: r.changesetId,
          runId: r.changeset.dailyRunId,
          parentId: r.parentId,
          filePath: r.filePath,
          lineRange: r.lineRange,
          body: r.body,
          resolved: r.resolvedAt !== null,
          createdAt: r.createdAt,
        }));
      });
    },

    async describe(p) {
      return runInTenant(p.organizationId, async (tx) => {
        const scope = { organizationId: p.organizationId, projectId: p.projectId };
        const inProject = { workflowRun: { dailyRun: { projectId: p.projectId } } };
        // One connection per transaction: these run one after another.
        const runs = await tx.dailyRun.count({ where: scope });
        const events = await tx.timelineEvent.aggregate({
          where: scope,
          _count: { _all: true },
          _min: { occurredAt: true },
          _max: { occurredAt: true },
        });
        const types = await tx.timelineEvent.groupBy({
          by: ['type'],
          where: scope,
          _count: { _all: true },
        });
        const kinds = await tx.agentStep.groupBy({
          by: ['agentKind'],
          where: { organizationId: p.organizationId, ...inProject },
          _count: { _all: true },
        });
        const toolCalls = await tx.toolCall.count({
          where: { organizationId: p.organizationId, step: inProject },
        });
        const comments = await tx.changesetComment.count({
          where: { organizationId: p.organizationId, changeset: { projectId: p.projectId } },
        });
        return {
          runs,
          events: events._count._all,
          toolCalls,
          comments,
          firstEventAt: events._min.occurredAt,
          lastEventAt: events._max.occurredAt,
          eventTypes: types
            .map((t) => ({ type: t.type, count: t._count._all }))
            .sort((a, b) => b.count - a.count),
          agentKinds: kinds
            .map((k) => ({ kind: k.agentKind, steps: k._count._all }))
            .sort((a, b) => b.steps - a.steps),
        };
      });
    },
  };
}

/** The production store (queries run in `withTenant`). */
export const runHistoryStore: RunHistoryStore = createRunHistoryStore();
