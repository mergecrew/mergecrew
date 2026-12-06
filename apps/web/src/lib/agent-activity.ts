/**
 * The agent activity panel (Live page and run page): types for
 * `GET …/runs/:runId/steps/:stepId/activity` (mirrors
 * apps/api/src/modules/run/step-activity.service.ts) and pure helpers
 * that turn a tool call into its one-line summary and its expandable
 * input / output sections. No React, no I/O.
 */
import { summarizerFor, type ActivityKind } from './run-story/skills';

export interface ActivityToolCall {
  id: string;
  sequence: number;
  name: string;
  input: unknown;
  inputTruncated: boolean;
  output: unknown;
  outputTruncated: boolean;
  isError: boolean;
  sideEffectClass: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export type TranscriptState = 'available' | 'pending' | 'missing' | 'unavailable';

export interface StepActivity {
  step: {
    id: string;
    runId: string;
    kind: string;
    agentRef: string;
    status: string;
    live: boolean;
    startedAt: string | null;
    finishedAt: string | null;
    failureReason: string | null;
    usd: number;
    modelCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  toolCalls: ActivityToolCall[];
  lastSequence: number;
  hasMore: boolean;
  output: unknown;
  outputTruncated: boolean;
  transcript: TranscriptState;
  messages: Array<{ text: string; truncated: boolean }>;
  messagesOmitted: number;
}

/** The browser-side URL for one step's activity (through the `/api/v1` proxy). */
export function activityUrl(
  orgSlug: string,
  projectSlug: string,
  runId: string,
  stepId: string,
  afterSequence?: number,
): string {
  const base = `/api/v1/orgs/${encodeURIComponent(orgSlug)}/projects/${encodeURIComponent(
    projectSlug,
  )}/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/activity`;
  return afterSequence === undefined ? base : `${base}?afterSequence=${afterSequence}`;
}

/**
 * Fold a newer response into what the panel already shows: tool calls
 * are appended by sequence (never duplicated), everything else comes
 * from the newer response.
 */
export function mergeActivity(prev: StepActivity | null, next: StepActivity): StepActivity {
  if (!prev || prev.step.id !== next.step.id) return next;
  const seen = new Set(prev.toolCalls.map((t) => t.sequence));
  const added = next.toolCalls.filter((t) => !seen.has(t.sequence));
  const toolCalls = added.length
    ? [...prev.toolCalls, ...added].sort((a, b) => a.sequence - b.sequence)
    : prev.toolCalls;
  return {
    ...next,
    toolCalls,
    lastSequence: Math.max(prev.lastSequence, next.lastSequence),
  };
}

/* ─────────────── one-line summaries ─────────────── */

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

function oneLine(s: string, max = 120): string {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Which icon family a tool belongs to (shared with the run story). */
export function toolKind(name: string): ActivityKind {
  return summarizerFor(name).kind;
}

/** The brief the skill returned with its output, if any. */
export function toolBrief(call: Pick<ActivityToolCall, 'output'>): string | null {
  return str(obj(call.output).brief);
}

/**
 * One line saying what a tool call was about, from its input: the path
 * for file tools, the query for searches, the URL for fetches, the
 * message for commits, the command for build tools (from the skill's
 * brief, since build tools take no input). Falls back to the brief or
 * the first short string in the input. Null when there is nothing.
 */
export function toolSummary(
  call: Pick<ActivityToolCall, 'name' | 'input' | 'output'>,
): string | null {
  const input = obj(call.input);
  const brief = toolBrief(call);
  const n = call.name;
  const path = str(input.path);
  if (n.startsWith('build.')) {
    // "type check: pnpm tsc --noEmit (exit=0)" → "pnpm tsc --noEmit (exit=0)"
    if (brief) return oneLine(brief.replace(/^[^:]{1,40}:\s*/, ''));
    return null;
  }
  if (n === 'repo.search') {
    const q = str(input.query) ?? str(input.pattern) ?? str(input.regex);
    if (q) return oneLine(path ? `${q} in ${path}` : q);
  }
  if (n === 'repo.git.commit') {
    const msg = str(input.message) ?? str(input.subject);
    if (msg) return oneLine(msg);
  }
  if (path) return oneLine(path);
  const paths = Array.isArray(input.paths)
    ? input.paths.filter((p): p is string => typeof p === 'string')
    : [];
  if (paths.length > 0)
    return oneLine(paths.length > 1 ? `${paths[0]} +${paths.length - 1} more` : paths[0]!);
  for (const k of ['query', 'q', 'url', 'command', 'cmd', 'title', 'id', 'ref', 'branch', 'name']) {
    const v = input[k];
    if (typeof v === 'number') return `${k} ${v}`;
    const s = str(v);
    if (s) return oneLine(s);
  }
  if (brief) return oneLine(brief);
  for (const v of Object.values(input)) {
    const s = str(v);
    if (s && s.length <= 200) return oneLine(s);
  }
  return null;
}

/* ─────────────── expanded input / output ─────────────── */

export type IoSection =
  | { kind: 'json'; label: string | null; text: string }
  | { kind: 'text'; label: string | null; text: string }
  | { kind: 'diff'; label: string | null; text: string };

const DIFF_HINT = /^(diff --git |--- \S|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m;

/** Whether a block of text reads as a unified diff. */
export function looksLikeDiff(text: string): boolean {
  if (!DIFF_HINT.test(text)) return false;
  return /^@@ -\d+/m.test(text) || /^diff --git /m.test(text);
}

function textSection(label: string | null, text: string): IoSection {
  return { kind: looksLikeDiff(text) ? 'diff' : 'text', label, text };
}

function json(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? 'null';
  } catch {
    return String(v);
  }
}

/** Long or multi-line strings read better as their own block than as an escaped JSON string. */
function isBlock(s: string): boolean {
  return s.includes('\n') || s.length > 160;
}

/**
 * Split a tool input or output into readable sections: long or
 * multi-line strings at the top level (and one level down, e.g.
 * `output.stdout`) become their own text block, diff-coloured when they
 * are a unified diff; everything else stays together as pretty JSON.
 */
export function ioSections(value: unknown): IoSection[] {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') return [textSection(null, value)];
  if (typeof value !== 'object' || Array.isArray(value))
    return [{ kind: 'json', label: null, text: json(value) }];

  const blocks: IoSection[] = [];
  const rest: Record<string, unknown> = {};
  const take = (
    prefix: string,
    o: Record<string, unknown>,
    into: Record<string, unknown>,
    depth: number,
  ) => {
    for (const [k, v] of Object.entries(o)) {
      const label = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string' && isBlock(v)) {
        blocks.push(textSection(label, v));
      } else if (depth === 0 && v && typeof v === 'object' && !Array.isArray(v)) {
        const inner: Record<string, unknown> = {};
        take(label, v as Record<string, unknown>, inner, depth + 1);
        if (Object.keys(inner).length > 0) into[k] = inner;
      } else {
        into[k] = v;
      }
    }
  };
  take('', value as Record<string, unknown>, rest, 0);
  const out: IoSection[] = [];
  if (Object.keys(rest).length > 0) out.push({ kind: 'json', label: null, text: json(rest) });
  return [...out, ...blocks];
}

/**
 * An edit's `old_string` → `new_string` as diff lines, so the panel can
 * show the change in the same colours as the changeset page. Null for
 * anything that isn't an edit.
 */
export function editAsDiff(call: Pick<ActivityToolCall, 'name' | 'input'>): string | null {
  if (call.name !== 'repo.edit_file') return null;
  const input = obj(call.input);
  const before = typeof input.old_string === 'string' ? input.old_string : null;
  const after = typeof input.new_string === 'string' ? input.new_string : null;
  if (before === null || after === null) return null;
  const lines = (s: string) => (s === '' ? [] : s.replace(/\n$/, '').split('\n'));
  const del = lines(before);
  const add = lines(after);
  const path = str(input.path) ?? 'file';
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${del.length} +1,${add.length} @@`,
    ...del.map((l) => `-${l}`),
    ...add.map((l) => `+${l}`),
  ].join('\n');
}

/* ─────────────── step output ─────────────── */

export type StepOutputView =
  | { type: 'markdown'; title: string; markdown: string; rest: string | null }
  | { type: 'review'; verdict: string; reasoning: string; requestedChanges: string[] }
  | { type: 'text'; text: string }
  | { type: 'json'; text: string }
  | null;

/**
 * How to show a step's structured output: a Planner's plan (or any
 * `markdown` report) as markdown, a Reviewer's verdict with its
 * requested changes, a Coder's final text, else pretty JSON.
 */
export function stepOutputView(output: unknown): StepOutputView {
  if (output === null || output === undefined) return null;
  if (typeof output === 'string') return output.trim() ? { type: 'text', text: output } : null;
  const o = obj(output);
  if (typeof o.planMarkdown === 'string' && o.planMarkdown.trim()) {
    return { type: 'markdown', title: 'Plan', markdown: o.planMarkdown, rest: null };
  }
  if ('verdict' in o) {
    const reasoning = str(o.reasoning) ?? str(o.summary) ?? '';
    return {
      type: 'review',
      verdict: str(o.verdict) ?? 'no verdict',
      reasoning,
      requestedChanges: Array.isArray(o.requestedChanges)
        ? o.requestedChanges.filter((c): c is string => typeof c === 'string' && c.trim() !== '')
        : [],
    };
  }
  const md = str(o.markdown);
  if (md) {
    const { markdown: _md, ...others } = o;
    return {
      type: 'markdown',
      title: 'Report',
      markdown: md,
      rest: Object.keys(others).length > 0 ? json(others) : null,
    };
  }
  for (const k of ['finalText', 'text', 'summary', 'message']) {
    const s = str(o[k]);
    if (s && Object.keys(o).length === 1) return { type: 'text', text: s };
  }
  if (Object.keys(o).length === 0 && !Array.isArray(output)) return null;
  return { type: 'json', text: json(output) };
}

/** "Approved" / "Asked for changes" / "Rejected" for a reviewer verdict. */
export function verdictLabel(v: string): {
  label: string;
  tone: 'positive' | 'negative' | 'neutral';
} {
  const s = v.toLowerCase();
  if (s === 'approve' || s === 'approved') return { label: 'Approved', tone: 'positive' };
  if (s === 'request_changes' || s === 'changes_requested' || s === 'changes') {
    return { label: 'Asked for changes', tone: 'negative' };
  }
  if (s === 'reject' || s === 'rejected') return { label: 'Rejected', tone: 'negative' };
  return { label: s.replace(/_/g, ' '), tone: 'neutral' };
}

/** "820ms", "4.2s", "3m 05s". */
export function shortDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/** "12.3k" style token counts. */
export function tokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
