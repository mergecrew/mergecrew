import {
  RUN_HISTORY_CANDIDATES_PER_SOURCE,
  RUN_HISTORY_SOURCES,
  runHistoryStore,
  type RunHistoryEvent,
  type RunHistorySource,
  type RunHistoryStore,
} from '@mergecrew/db';
import { ValidationError } from '@mergecrew/domain';
import { redactSecrets, redactSecretsInValue } from '../secret-scanner.js';
import type { AnySkill, SkillExecutionContext } from '../types.js';

/**
 * Run history skills (#1125): an agent searches and reads its project's
 * own past runs, verbatim. Timeline events (plans, verdicts, review
 * requests, CI and deploy outcomes, failures), stored tool calls with
 * their full inputs and outputs, and changeset review comments.
 *
 * Read-only and scoped to the calling run's org and project: the store
 * runs every query in the tenant scope and filters on the project, and
 * nothing in the input can name another project. Output is size-capped
 * and secrets are redacted.
 *
 * Opt-in: no default lifecycle binds these skills yet (see #1126).
 */

export const HISTORY_SEARCH_DEFAULT_LIMIT = 10;
export const HISTORY_SEARCH_MAX_LIMIT = 25;
export const HISTORY_QUERY_MAX_CHARS = 500;
export const HISTORY_SNIPPET_MAX_CHARS = 400;
/** Default and maximum characters of text `history.read` returns per call. */
export const HISTORY_READ_DEFAULT_CHARS = 20_000;
export const HISTORY_READ_MAX_CHARS = 60_000;
export const HISTORY_READ_MIN_CHARS = 1_000;
/** A payload longer than this is shown cut inside a window of several events. */
export const HISTORY_EVENT_PREVIEW_CHARS = 4_000;
export const HISTORY_WINDOW_MAX_SIDE = 25;
export const HISTORY_RUN_PAGE_DEFAULT = 30;
export const HISTORY_RUN_PAGE_MAX = 100;
const TOOL_INPUT_PREVIEW_CHARS = 2_000;
const COMMENT_MAX_CHARS = 4_000;

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_RE = new RegExp(`^${UUID}$`);

export type HistoryRef =
  | { kind: 'event'; id: string }
  | { kind: 'run'; id: string }
  | { kind: 'toolcall'; id: string }
  | { kind: 'toolcall_seq'; agentStepId: string; sequence: number }
  | { kind: 'comment'; id: string };

export const HISTORY_REF_FORMATS = [
  'event:<event id>',
  'run:<run id>',
  'toolcall:<tool call id>',
  'toolcall:<agent step id>:<sequence>',
  'comment:<comment id>',
] as const;

/** Parse a `history.read` reference. Throws a ValidationError naming the accepted forms. */
export function parseHistoryRef(raw: unknown): HistoryRef {
  const ref = typeof raw === 'string' ? raw.trim() : '';
  const m = new RegExp(`^(event|run|toolcall|comment):(${UUID})(?::(\\d{1,9}))?$`).exec(ref);
  if (m) {
    const [, kind, id, seq] = m;
    if (seq !== undefined) {
      if (kind === 'toolcall')
        return { kind: 'toolcall_seq', agentStepId: id!.toLowerCase(), sequence: Number(seq) };
    } else {
      return { kind: kind as 'event' | 'run' | 'toolcall' | 'comment', id: id!.toLowerCase() };
    }
  }
  throw new ValidationError(
    `history.read: ref "${ref.slice(0, 120)}" is not a history reference; use one of ${HISTORY_REF_FORMATS.join(', ')} (search hits carry a ready-made ref)`,
  );
}

export function eventRef(eventId: string): string {
  return `event:${eventId}`;
}

function hitRef(source: RunHistorySource, id: string): string {
  if (source === 'events') return `event:${id}`;
  if (source === 'tool_calls') return `toolcall:${id}`;
  return `comment:${id}`;
}

function intInRange(raw: unknown, name: string, min: number, max: number, dflt: number): number {
  if (raw === undefined || raw === null) return dflt;
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(`${name} must be an integer from ${min} to ${max}`);
  }
  return n;
}

function optionalString(raw: unknown, name: string, max = 100): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > max) {
    throw new ValidationError(`${name} must be a string of at most ${max} characters`);
  }
  return raw.trim() || undefined;
}

/** `since`: an ISO date / date-time, or a relative `<n>d` / `<n>h`. */
export function parseSince(raw: unknown, now = new Date()): Date | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new ValidationError('since must be a string');
  const rel = /^(\d{1,4})([dh])$/.exec(raw.trim());
  if (rel) {
    const ms = Number(rel[1]) * (rel[2] === 'd' ? 86_400_000 : 3_600_000);
    return new Date(now.getTime() - ms);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(raw.trim())) {
    const d = new Date(raw.trim());
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw new ValidationError(
    `since must be an ISO date (2026-11-30), a date-time, or a relative "<n>d" / "<n>h"; got "${raw.slice(0, 40)}"`,
  );
}

function requireScope(ctx: SkillExecutionContext, skill: string): void {
  if (!ctx.organizationId || !ctx.projectId) {
    throw new ValidationError(`${skill}: no project in this context`);
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'string') return value;
  try {
    // Same shape the model saw when the result was first returned.
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Slice `text` at `offset` up to `maxChars`, with an explicit continuation. */
export function pageText(text: string, offset: number, maxChars: number) {
  const totalChars = text.length;
  const start = Math.min(offset, totalChars);
  const end = Math.min(start + maxChars, totalChars);
  const truncated = end < totalChars;
  return {
    text: text.slice(start, end),
    offset: start,
    totalChars,
    truncated,
    ...(truncated ? { nextOffset: end } : {}),
  };
}

function agentKindOf(actor: unknown): string | null {
  if (actor && typeof actor === 'object' && 'agentKind' in actor) {
    const k = (actor as { agentKind?: unknown }).agentKind;
    return typeof k === 'string' ? k : null;
  }
  return null;
}

function actorLabel(actor: unknown): string {
  if (!actor || typeof actor !== 'object') return 'unknown';
  const a = actor as { kind?: unknown; agentKind?: unknown };
  if (a.kind === 'agent') return typeof a.agentKind === 'string' ? `agent:${a.agentKind}` : 'agent';
  return typeof a.kind === 'string' ? a.kind : 'unknown';
}

interface ShownEvent {
  ref: string;
  seq: string;
  type: string;
  at: string;
  actor: string;
  agentStepId: string | null;
  changesetId: string | null;
  payload?: unknown;
  payloadText?: string;
  payloadTruncated?: {
    totalChars: number;
    nextOffset?: number;
    continueWith: Record<string, unknown>;
  };
}

/** An event as shown to the model; a long payload is cut to `cap` characters from `offset`. */
function showEvent(e: RunHistoryEvent, cap: number, offset = 0): ShownEvent {
  const base = {
    ref: eventRef(e.eventId),
    seq: e.seq,
    type: e.type,
    at: e.occurredAt.toISOString(),
    actor: actorLabel(e.actor),
    agentStepId: e.agentStepId,
    changesetId: e.changesetId,
  };
  const text = stringify(e.payload);
  if (offset === 0 && text.length <= cap) return { ...base, payload: e.payload };
  const page = pageText(text, offset, cap);
  return {
    ...base,
    payloadText: page.text,
    ...(page.truncated || offset > 0
      ? {
          payloadTruncated: {
            totalChars: page.totalChars,
            ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
            continueWith: {
              ref: base.ref,
              before: 0,
              after: 0,
              offset: page.nextOffset ?? page.offset,
            },
          },
        }
      : {}),
  };
}

function size(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

/** Redact secrets in the whole output; note how many were replaced. */
function redacted<T extends Record<string, unknown>>(output: T): T & { redacted?: number } {
  const r = redactSecretsInValue(output);
  return r.count > 0 ? { ...r.value, redacted: r.count } : r.value;
}

export function createHistorySkills(store: RunHistoryStore): AnySkill[] {
  const historySearch: AnySkill = {
    name: 'history.search',
    description:
      "Full-text search over this project's past runs, verbatim: timeline events (plans, specs, review verdicts and requested changes, CI/test and deploy outcomes, failures), stored tool calls with their full inputs and outputs (test and build logs, file reads, searches), and reviewer comments on changesets. " +
      'Query syntax is web-search style: words (stemmed, all must match), "quoted phrases", `or`, `-excluded`. ' +
      'Returns the best-ranked hits among the most recent matches, each with a short snippet (matches in **bold**) and a `ref` to pass to history.read for the full text and surrounding events. ' +
      'Filter with sources, eventTypes, agentKind, skill, runId or since (ISO date or "14d"). history.describe lists the event types and agent kinds present.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Words or "phrases" to find, e.g. `"TypeError" checkout -flaky` or `migration or schema`.',
        },
        sources: {
          type: 'array',
          items: { type: 'string', enum: [...RUN_HISTORY_SOURCES] },
          description: 'Where to search. Default: all (events, tool_calls, comments).',
        },
        eventTypes: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Timeline event types to keep, e.g. ["CHANGESET_TESTS_FAILED", "REVIEW_CHANGES_REQUESTED"]. Searches events only.',
        },
        agentKind: {
          type: 'string',
          description: 'Only events and tool calls of this agent kind, e.g. "Reviewer".',
        },
        skill: {
          type: 'string',
          description: 'Only tool calls of this skill, e.g. "build.run_unit_tests".',
        },
        runId: { type: 'string', description: 'Only this run.' },
        since: {
          type: 'string',
          description: 'Only after this time: ISO date / date-time, or "<n>d" / "<n>h" ago.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: HISTORY_SEARCH_MAX_LIMIT,
          description: `Hits to return (default ${HISTORY_SEARCH_DEFAULT_LIMIT}, max ${HISTORY_SEARCH_MAX_LIMIT}).`,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    sideEffectClass: 'read',
    capabilities: ['history.read'],
    timeoutMs: 20_000,
    async execute(input: any, ctx) {
      requireScope(ctx, 'history.search');
      const query = typeof input?.query === 'string' ? input.query.trim() : '';
      if (!query) throw new ValidationError('history.search: query is required');
      if (query.length > HISTORY_QUERY_MAX_CHARS) {
        throw new ValidationError(
          `history.search: query is longer than ${HISTORY_QUERY_MAX_CHARS} characters`,
        );
      }
      let sources: RunHistorySource[] | undefined;
      if (input?.sources !== undefined) {
        if (
          !Array.isArray(input.sources) ||
          input.sources.some((s: unknown) => !RUN_HISTORY_SOURCES.includes(s as RunHistorySource))
        ) {
          throw new ValidationError(
            `history.search: sources must be a list of ${RUN_HISTORY_SOURCES.join(', ')}`,
          );
        }
        sources = [...new Set(input.sources as RunHistorySource[])];
      }
      let eventTypes: string[] | undefined;
      if (input?.eventTypes !== undefined) {
        if (
          !Array.isArray(input.eventTypes) ||
          input.eventTypes.length > 30 ||
          input.eventTypes.some((t: unknown) => typeof t !== 'string' || !/^[A-Z_]{1,64}$/.test(t))
        ) {
          throw new ValidationError(
            'history.search: eventTypes must be a list of event type names like "RUN_FAILED"',
          );
        }
        eventTypes = input.eventTypes.length ? input.eventTypes : undefined;
      }
      const runId = optionalString(input?.runId, 'runId', 64);
      if (runId && !UUID_RE.test(runId))
        throw new ValidationError('history.search: runId must be a run id (uuid)');
      const limit = intInRange(
        input?.limit,
        'limit',
        1,
        HISTORY_SEARCH_MAX_LIMIT,
        HISTORY_SEARCH_DEFAULT_LIMIT,
      );

      const hits = await store.search({
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
        query,
        sources,
        eventTypes,
        agentKind: optionalString(input?.agentKind, 'agentKind'),
        skill: optionalString(input?.skill, 'skill'),
        runId: runId?.toLowerCase(),
        since: parseSince(input?.since),
        limit,
      });

      const shown = hits.slice(0, limit).map((h) => ({
        ref: hitRef(h.source, h.id),
        source: h.source,
        kind: h.kind,
        runId: h.runId,
        ...(h.runId && h.runId === ctx.runId ? { currentRun: true } : {}),
        agentKind: h.agentKind,
        ...(h.source === 'events' ? { seq: h.seq } : {}),
        ...(h.source === 'tool_calls'
          ? {
              agentStepId: h.agentStepId,
              sequence: h.seq === null ? null : Number(h.seq),
              isError: h.isError,
            }
          : {}),
        at: h.occurredAt.toISOString(),
        snippet: clip(
          redactSecrets(h.snippet.replace(/\s+/g, ' ').trim()).text,
          HISTORY_SNIPPET_MAX_CHARS,
        ),
      }));
      const output = redacted({
        query,
        hits: shown,
        note:
          shown.length === 0
            ? 'No matches. Try fewer or different words, `or` between alternatives, or drop filters. Very common words are ignored.'
            : `Ranked among the ${RUN_HISTORY_CANDIDATES_PER_SOURCE} most recent matches per source. Pass a hit's ref to history.read for the full text and surrounding events.`,
      });
      return {
        output,
        brief: `${shown.length} history hit${shown.length === 1 ? '' : 's'} for "${clip(query, 60)}"`,
      };
    },
  };

  const historyRead: AnySkill = {
    name: 'history.read',
    description:
      "Read this project's run history verbatim by reference (the `ref` of a history.search hit). " +
      '`event:<id>`: that event with `before`/`after` neighbouring events of the same run (default 3 each). ' +
      "`run:<id>`: a run's events in order, from `offset` (an event index). " +
      "`toolcall:<id>` or `toolcall:<agent step id>:<sequence>`: one stored tool call's full output, from `offset` (a character index); use it to get back a tool result that was cleared from your context. " +
      '`comment:<id>`: a review comment with its replies. ' +
      `Output is capped at maxChars (default ${HISTORY_READ_DEFAULT_CHARS}); a cut result says truncated and gives the call that continues it.`,
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: `One of ${HISTORY_REF_FORMATS.join(', ')}.` },
        before: {
          type: 'integer',
          minimum: 0,
          maximum: HISTORY_WINDOW_MAX_SIDE,
          description: 'event refs: earlier events to include (default 3).',
        },
        after: {
          type: 'integer',
          minimum: 0,
          maximum: HISTORY_WINDOW_MAX_SIDE,
          description: 'event refs: later events to include (default 3).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description:
            'toolcall refs and single events: character to start from. run refs: event index to start from.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: HISTORY_RUN_PAGE_MAX,
          description: `run refs: events to return (default ${HISTORY_RUN_PAGE_DEFAULT}).`,
        },
        maxChars: {
          type: 'integer',
          minimum: HISTORY_READ_MIN_CHARS,
          maximum: HISTORY_READ_MAX_CHARS,
          description: `Most characters of text to return (default ${HISTORY_READ_DEFAULT_CHARS}).`,
        },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    sideEffectClass: 'read',
    capabilities: ['history.read'],
    timeoutMs: 20_000,
    async execute(input: any, ctx) {
      requireScope(ctx, 'history.read');
      const ref = parseHistoryRef(input?.ref);
      const maxChars = intInRange(
        input?.maxChars,
        'maxChars',
        HISTORY_READ_MIN_CHARS,
        HISTORY_READ_MAX_CHARS,
        HISTORY_READ_DEFAULT_CHARS,
      );
      const offset = intInRange(input?.offset, 'offset', 0, Number.MAX_SAFE_INTEGER, 0);
      const scope = { organizationId: ctx.organizationId, projectId: ctx.projectId };
      const refText = String(input.ref).trim();
      const notFound = (what: string) => {
        throw new ValidationError(`history.read: no ${what} ${refText} in this project's history`);
      };

      if (ref.kind === 'toolcall' || ref.kind === 'toolcall_seq') {
        const call = await store.toolCall(
          ref.kind === 'toolcall'
            ? { ...scope, id: ref.id }
            : { ...scope, agentStepId: ref.agentStepId, sequence: ref.sequence },
        );
        if (!call) return notFound('tool call');
        // Redact the whole text before paging so offsets stay stable.
        const full = redactSecrets(stringify(call.output));
        const page = pageText(full.text, offset, maxChars);
        const inputText = redactSecrets(stringify(call.input));
        const output = {
          ref: `toolcall:${call.id}`,
          kind: 'tool_call',
          runId: call.runId,
          ...(call.runId === ctx.runId ? { currentRun: true } : {}),
          agentStepId: call.agentStepId,
          agentKind: call.agentKind,
          sequence: call.sequence,
          skill: call.skillName,
          isError: call.isError,
          startedAt: call.startedAt.toISOString(),
          finishedAt: call.finishedAt?.toISOString() ?? null,
          input: clip(inputText.text, TOOL_INPUT_PREVIEW_CHARS),
          output: page.text,
          offset: page.offset,
          totalChars: page.totalChars,
          truncated: page.truncated,
          ...(page.truncated
            ? {
                nextOffset: page.nextOffset,
                note: `truncated: ${page.totalChars - (page.nextOffset ?? 0)} more characters; call history.read with { "ref": "toolcall:${call.id}", "offset": ${page.nextOffset} } to continue`,
              }
            : {}),
          ...(full.count + inputText.count > 0 ? { redacted: full.count + inputText.count } : {}),
        };
        return {
          output,
          brief: `${call.skillName} output ${page.offset}-${page.offset + page.text.length} of ${page.totalChars} chars`,
        };
      }

      if (ref.kind === 'comment') {
        const thread = await store.commentThread({ ...scope, id: ref.id });
        if (!thread) return notFound('comment');
        const output = redacted({
          ref: `comment:${ref.id}`,
          kind: 'comment_thread',
          changesetId: thread[0]?.changesetId ?? null,
          runId: thread[0]?.runId ?? null,
          comments: thread.map((c) => ({
            ref: `comment:${c.id}`,
            replyTo: c.parentId ? `comment:${c.parentId}` : null,
            filePath: c.filePath,
            lineRange: c.lineRange,
            resolved: c.resolved,
            at: c.createdAt.toISOString(),
            body: clip(c.body, COMMENT_MAX_CHARS),
          })),
        });
        return { output, brief: `comment thread (${thread.length})` };
      }

      if (ref.kind === 'run') {
        const limit = intInRange(
          input?.limit,
          'limit',
          1,
          HISTORY_RUN_PAGE_MAX,
          HISTORY_RUN_PAGE_DEFAULT,
        );
        const page = await store.runEvents({ ...scope, runId: ref.id, offset, limit });
        if (!page) return notFound('run');
        const events: ShownEvent[] = [];
        let used = 0;
        for (const e of page.events) {
          const shown = showEvent(e, HISTORY_EVENT_PREVIEW_CHARS);
          const n = size(shown);
          if (events.length > 0 && used + n > maxChars) break;
          events.push(shown);
          used += n;
        }
        const next = offset + events.length;
        const more = next < page.total;
        const output = redacted({
          ref: `run:${ref.id}`,
          kind: 'run',
          runId: ref.id,
          ...(ref.id === ctx.runId ? { currentRun: true } : {}),
          totalEvents: page.total,
          offset,
          events,
          truncated: more,
          ...(more
            ? {
                nextOffset: next,
                note: `truncated: ${page.total - next} more events; call history.read with { "ref": "run:${ref.id}", "offset": ${next} } to continue`,
              }
            : {}),
        });
        return { output, brief: `run events ${offset}-${next} of ${page.total}` };
      }

      // event window
      const before = intInRange(input?.before, 'before', 0, HISTORY_WINDOW_MAX_SIDE, 3);
      const after = intInRange(input?.after, 'after', 0, HISTORY_WINDOW_MAX_SIDE, 3);
      const win = await store.eventWindow({ ...scope, eventId: ref.id, before, after });
      if (!win) return notFound('event');
      const anchor = win.events[win.anchorIndex]!;
      const single = before === 0 && after === 0;
      // The anchor gets the whole budget when it is read alone (paged by
      // offset), else the preview size. Neighbours are added nearest first
      // while they fit.
      const anchorShown = showEvent(
        anchor,
        single ? maxChars : HISTORY_EVENT_PREVIEW_CHARS,
        single ? offset : 0,
      );
      const kept = new Map<number, ShownEvent>([[win.anchorIndex, anchorShown]]);
      let used = size(anchorShown);
      let cut = false;
      for (let d = 1; d < win.events.length && !cut; d++) {
        for (const i of [win.anchorIndex - d, win.anchorIndex + d]) {
          const e = win.events[i];
          if (!e) continue;
          const shown = showEvent(e, HISTORY_EVENT_PREVIEW_CHARS);
          const n = size(shown);
          if (used + n > maxChars) {
            cut = true;
            break;
          }
          kept.set(i, shown);
          used += n;
        }
      }
      const indexes = [...kept.keys()].sort((a, b) => a - b);
      const events = indexes.map((i) => kept.get(i)!);
      const first = indexes[0]!;
      const last = indexes[indexes.length - 1]!;
      const moreBefore = first > 0 || win.hasMoreBefore;
      const moreAfter = last < win.events.length - 1 || win.hasMoreAfter;
      const output = redacted({
        ref: eventRef(anchor.eventId),
        kind: 'events',
        runId: anchor.runId,
        ...(anchor.runId && anchor.runId === ctx.runId ? { currentRun: true } : {}),
        agentKind: agentKindOf(anchor.actor),
        events,
        hasMoreBefore: moreBefore,
        hasMoreAfter: moreAfter,
        ...(cut
          ? {
              truncated: true,
              note: `truncated at ${maxChars} characters; read further with history.read on the first or last event's ref, or a run:<run id> ref with an offset`,
            }
          : {}),
      });
      return {
        output,
        brief: `${events.length} event${events.length === 1 ? '' : 's'} around ${anchor.type}`,
      };
    },
  };

  const historyDescribe: AnySkill = {
    name: 'history.describe',
    description:
      "What this project's run history holds: how many runs, events, tool calls and review comments, the date range, and which event types and agent kinds appear (to use as history.search filters).",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    sideEffectClass: 'read',
    capabilities: ['history.read'],
    timeoutMs: 20_000,
    async execute(_input: any, ctx) {
      requireScope(ctx, 'history.describe');
      const s = await store.describe({
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
      });
      const output = {
        runs: s.runs,
        events: s.events,
        toolCalls: s.toolCalls,
        reviewComments: s.comments,
        from: s.firstEventAt?.toISOString() ?? null,
        to: s.lastEventAt?.toISOString() ?? null,
        eventTypes: s.eventTypes.slice(0, 60),
        agentKinds: s.agentKinds.slice(0, 40),
        searchable: {
          events:
            'timeline event payloads: plans, specs, review verdicts and requested changes, CI/test and deploy outcomes, failures (tool-call events are searched through tool_calls)',
          tool_calls:
            'skill name, input and output of every stored tool call (long text: first and last 32,000 characters are indexed)',
          comments: 'review comments on changesets, with file path',
        },
        refs: HISTORY_REF_FORMATS,
        scope: 'this project only',
      };
      return { output, brief: `${s.runs} runs, ${s.events} events` };
    },
  };

  return [historySearch, historyRead, historyDescribe];
}

export const historySkills: AnySkill[] = createHistorySkills(runHistoryStore);
