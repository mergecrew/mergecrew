/**
 * Per-agent timings for the Live page: how long each step took, the
 * running one's live elapsed time, and per-agent totals across review
 * loops and retries. Pure; the page passes in its one-second `now`.
 *
 * Steps come from the snapshot (authoritative, with cost) and from the
 * lane's event feed, which knows about a step starting or finishing
 * before the next snapshot poll does.
 */
import type { LiveStep } from './types';
import type { StepSeen } from './reduce';
import { duration, elapsed, usd } from './format';

export type StepPhase =
  | 'queued'
  | 'running'
  | 'paused'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export interface StepTiming {
  id: string;
  ref: string;
  kind: string | null;
  /** 1-based: the agent's Nth step in the run. */
  attempt: number;
  phase: StepPhase;
  startedAt: string | null;
  finishedAt: string | null;
  /** Null when only the event feed knows the step so far. */
  usd: number | null;
}

const TERMINAL: StepPhase[] = ['done', 'failed', 'skipped', 'cancelled'];

function phaseOf(status: string, startedAt: string | null, finishedAt: string | null): StepPhase {
  switch (status) {
    case 'pending':
      return 'queued';
    case 'running':
      return 'running';
    case 'done':
    case 'failed':
    case 'skipped':
    case 'cancelled':
      return status;
    default:
      if (status.startsWith('paused')) return 'paused';
      if (finishedAt) return 'done';
      return startedAt ? 'running' : 'queued';
  }
}

/**
 * One list of steps, oldest first (not-started last), from the snapshot
 * plus whatever the lane's feed has seen since. Attempt numbers are
 * counted over the merged list.
 */
export function mergeSteps(
  steps: LiveStep[] | undefined,
  seen?: Record<string, StepSeen> | null,
  kindOf?: (ref: string) => string | null,
): StepTiming[] {
  const byId = new Map<string, StepTiming>();
  for (const s of steps ?? []) {
    byId.set(s.id, {
      id: s.id,
      ref: s.ref,
      kind: s.kind,
      attempt: 0,
      phase: phaseOf(s.status, s.startedAt, s.finishedAt),
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      usd: Number.isFinite(s.usd) ? s.usd : null,
    });
  }
  for (const [id, f] of Object.entries(seen ?? {})) {
    const base = byId.get(id);
    if (!base) {
      byId.set(id, {
        id,
        ref: f.ref,
        kind: kindOf?.(f.ref) ?? null,
        attempt: 0,
        phase: f.status,
        startedAt: f.startedAt,
        finishedAt: f.finishedAt,
        usd: null,
      });
      continue;
    }
    // The feed is ahead of the snapshot: the step started or finished
    // since the last poll. A finished snapshot row always wins.
    if (TERMINAL.includes(base.phase)) continue;
    if (f.status !== 'running') {
      byId.set(id, {
        ...base,
        phase: f.status,
        startedAt: base.startedAt ?? f.startedAt,
        finishedAt: base.finishedAt ?? f.finishedAt,
      });
    } else if (base.phase === 'queued' && f.startedAt) {
      byId.set(id, { ...base, phase: 'running', startedAt: f.startedAt });
    }
  }
  const t = (iso: string | null) => (iso ? Date.parse(iso) : Number.POSITIVE_INFINITY);
  const ordered = [...byId.values()]
    .map((s, i) => ({ s, i }))
    .sort((a, b) => t(a.s.startedAt) - t(b.s.startedAt) || a.i - b.i)
    .map((x) => x.s);
  const count = new Map<string, number>();
  return ordered.map((s) => {
    const n = (count.get(s.ref) ?? 0) + 1;
    count.set(s.ref, n);
    return { ...s, attempt: n };
  });
}

/** How long a step ran (so far, if still going); null if it never started or was skipped. */
export function stepMs(s: StepTiming, nowMs: number): number | null {
  if (!s.startedAt || s.phase === 'queued' || s.phase === 'skipped') return null;
  const end = s.finishedAt ? Date.parse(s.finishedAt) : TERMINAL.includes(s.phase) ? null : nowMs;
  if (end == null) return null;
  return Math.max(0, end - Date.parse(s.startedAt));
}

/** "3m 05s", live for a running step; "—" before it starts; "skipped". */
export function stepDuration(s: StepTiming, nowMs: number): string {
  if (s.phase === 'skipped') return 'skipped';
  if (s.phase === 'running' || s.phase === 'paused') return elapsed(s.startedAt, nowMs);
  const ms = stepMs(s, nowMs);
  return ms == null ? '—' : duration(ms);
}

export interface AgentTiming {
  ref: string;
  /** Every step of this agent in the run, oldest first. */
  steps: StepTiming[];
  /** Steps that actually ran (not queued or skipped). */
  ran: number;
  /** Time across every step that ran, including the running one. */
  totalMs: number;
  /** Cost across its steps; null when none is known yet. */
  usd: number | null;
  /** The step at work right now, if any. */
  current: StepTiming | null;
}

export function timingsByAgent(steps: StepTiming[], nowMs: number): Record<string, AgentTiming> {
  const out: Record<string, AgentTiming> = {};
  for (const s of steps) {
    const a = (out[s.ref] ??= {
      ref: s.ref,
      steps: [],
      ran: 0,
      totalMs: 0,
      usd: null,
      current: null,
    });
    a.steps.push(s);
    const ms = stepMs(s, nowMs);
    if (ms != null) {
      a.ran += 1;
      a.totalMs += ms;
    }
    if (s.usd != null) a.usd = (a.usd ?? 0) + s.usd;
    if (s.phase === 'running' || s.phase === 'paused') a.current = s;
  }
  return out;
}

/** Cents are noise next to a duration; show cost only once it's worth reading. */
function cost(n: number | null): string | null {
  return n != null && n >= 0.005 ? usd(n) : null;
}

/**
 * The compact timing line on a graph node, fitted into `max` characters
 * (cost is dropped first when it doesn't fit). Null when there's nothing
 * to time yet, so the node keeps its usual "waiting" line.
 *   running:  "working 1m 05s", "working 40s · #2"
 *   finished: "✓ 3m 05s · $0.42", "✓ 12m 05s ×3 · $1.10"
 *   failed:   "failed 2m 10s"
 */
export function nodeTimingLine(
  a: AgentTiming | undefined,
  state: 'waiting' | 'active' | 'done' | 'skipped' | 'failed',
  nowMs: number,
  max: number,
): string | null {
  if (!a) return null;
  if (state === 'skipped') return 'skipped';
  const fit = (main: string, extra: string | null) =>
    extra && `${main} · ${extra}`.length <= max ? `${main} · ${extra}` : main;
  if (state === 'active') {
    if (!a.current) return null;
    return fit(
      `working ${stepDuration(a.current, nowMs)}`,
      a.current.attempt > 1 ? `#${a.current.attempt}` : null,
    );
  }
  if (a.ran === 0) return null;
  const times = a.ran > 1 ? ` ×${a.ran}` : '';
  const prefix = state === 'failed' ? 'failed' : '✓';
  return fit(`${prefix} ${duration(a.totalMs)}${times}`, cost(a.usd));
}

/** Tooltip text: each attempt's time and cost, then the total. */
export function agentTimingDetail(a: AgentTiming | undefined, nowMs: number): string | null {
  if (!a || a.steps.length === 0) return null;
  const parts = a.steps.map((s) => {
    const c = cost(s.usd);
    const head = a.steps.length > 1 ? `#${s.attempt} ` : '';
    const what =
      s.phase === 'running' || s.phase === 'paused'
        ? `${s.phase} ${stepDuration(s, nowMs)}`
        : stepDuration(s, nowMs);
    return `${head}${what}${c ? ` (${c})` : ''}`;
  });
  if (a.ran > 1) {
    const c = cost(a.usd);
    parts.push(`total ${duration(a.totalMs)}${c ? ` (${c})` : ''}`);
  }
  return parts.join(', ');
}
