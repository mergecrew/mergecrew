'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { clsx } from 'clsx';
import { ExternalLink } from 'lucide-react';
import { Card, StatusDot } from '@/components/ui';
import { AgentActivityPanel, type ActivityTarget } from '@/components/agent-activity-panel';
import {
  agentNode,
  graphForLane,
  type AgentGraph as Graph,
  type LiveGraphs,
} from '@/lib/live/graph';
import {
  applyEvent,
  laneFromRun,
  refreshLane,
  type LaneState,
} from '@/lib/live/reduce';
import { runStatusLine, startingActivity } from '@/lib/live/activity';
import { demoLengthMs, demoRecording, demoSnapshotAt } from '@/lib/live/demo';
import { elapsed, nextScheduledRun, until, usd } from '@/lib/live/format';
import {
  agentTimingDetail,
  mergeSteps,
  nodeTimingLine,
  stepDuration,
  timingsByAgent,
  type StepTiming,
} from '@/lib/live/timing';
import { relativeTime } from '@/lib/format';
import { safeVcsUrl } from '@/lib/pr-links';
import type { LiveActiveRun, LiveEvent, LiveSnapshot } from '@/lib/live/types';
import { AgentGraph, lineMax, type NodeState, type NodeTiming } from './agent-graph';

type Conn = 'connecting' | 'live' | 'polling' | 'demo';

/** Events that change what the snapshot knows (cost, PR, run list). */
const REFRESH_ON = new Set([
  'RUN_STARTED',
  'RUN_COMPLETED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'RUN_PAUSED_RATE_LIMIT',
  'RUN_PAUSED_GATE',
  'RUN_PAUSED_BUDGET',
  'RUN_RESUMED',
  'AGENT_STEP_COMPLETED',
  'AGENT_STEP_FAILED',
  'CHANGESET_OPENED',
]);

/** Poll intervals: slow while the stream is up, faster when it isn't. */
function pollEvery(conn: Conn, hasActive: boolean): number {
  if (conn === 'live') return hasActive ? 20_000 : 60_000;
  return hasActive ? 10_000 : 30_000;
}

function useNow(stepMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(t);
  }, [stepMs]);
  return now;
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const on = () => setReduced(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return reduced;
}

/** Phone width: lanes draw their graph top to bottom. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 639px)');
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

function lanesFrom(prev: Record<string, LaneState>, snap: LiveSnapshot): Record<string, LaneState> {
  const next: Record<string, LaneState> = {};
  for (const run of snap.active) {
    const lane = prev[run.id];
    next[run.id] = lane ? refreshLane(lane, run) : laneFromRun(run);
  }
  return next;
}

export function LiveBoard({
  orgSlug,
  projectSlug,
  graphs,
  initial,
  demo,
}: {
  orgSlug: string;
  projectSlug: string;
  graphs: LiveGraphs;
  initial: LiveSnapshot | null;
  demo: boolean;
}) {
  const base = `/api/v1/orgs/${orgSlug}/projects/${projectSlug}/live`;
  const [snap, setSnap] = useState<LiveSnapshot | null>(initial);
  const [lanes, setLanes] = useState<Record<string, LaneState>>(() =>
    initial ? lanesFrom({}, initial) : {},
  );
  const [conn, setConn] = useState<Conn>(demo ? 'demo' : 'connecting');
  const [loadError, setLoadError] = useState(false);
  // The agent step whose activity panel is open. The demo has no real
  // steps to load, so its nodes don't open anything.
  const [target, setTarget] = useState<ActivityTarget | null>(null);
  const openStep = demo ? undefined : setTarget;
  const lanesRef = useRef(lanes);
  lanesRef.current = lanes;

  const applySnapshot = useCallback((s: LiveSnapshot) => {
    setSnap(s);
    setLanes((prev) => lanesFrom(prev, s));
  }, []);

  // ── Real data: snapshot fetches ────────────────────────────────────
  const inFlight = useRef(false);
  const lastFetch = useRef(0);
  const refetch = useCallback(async () => {
    if (demo || inFlight.current) return;
    inFlight.current = true;
    lastFetch.current = Date.now();
    try {
      const res = await fetch(base, { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) throw new Error(String(res.status));
      applySnapshot((await res.json()) as LiveSnapshot);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      inFlight.current = false;
    }
  }, [applySnapshot, base, demo]);

  // Coalesce bursts of run-level events into one fetch.
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefetch = useCallback(
    (delay = 1_500) => {
      if (refetchTimer.current) return;
      const wait = Math.max(delay, 2_000 - (Date.now() - lastFetch.current));
      refetchTimer.current = setTimeout(() => {
        refetchTimer.current = null;
        void refetch();
      }, wait);
    },
    [refetch],
  );
  useEffect(
    () => () => {
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
    },
    [],
  );

  // ── Real data: SSE, batched into one state update per frame ───────
  useEffect(() => {
    if (demo || typeof EventSource === 'undefined') {
      if (!demo) setConn('polling');
      return;
    }
    const es = new EventSource(`${base}/stream`, { withCredentials: true });
    let queue: LiveEvent[] = [];
    let frame: number | null = null;
    const flush = () => {
      frame = null;
      const batch = queue;
      queue = [];
      let unknownRun = false;
      setLanes((prev) => {
        let next = prev;
        for (const e of batch) {
          const lane = next[e.runId];
          if (!lane) continue;
          next = next === prev ? { ...prev } : next;
          next[e.runId] = applyEvent(lane, e);
        }
        return next;
      });
      for (const e of batch) {
        if (!lanesRef.current[e.runId]) unknownRun = true;
      }
      if (unknownRun || batch.some((e) => REFRESH_ON.has(e.type))) scheduleRefetch();
    };
    const onLive = (msg: MessageEvent) => {
      try {
        queue.push(JSON.parse(msg.data) as LiveEvent);
      } catch {
        return;
      }
      if (frame === null) frame = requestAnimationFrame(flush);
    };
    es.onopen = () => {
      setConn('live');
      // Catch up on anything missed while (re)connecting.
      scheduleRefetch(0);
    };
    es.onerror = () => setConn('polling');
    es.addEventListener('live', onLive as EventListener);
    return () => {
      es.removeEventListener('live', onLive as EventListener);
      es.close();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [base, demo, scheduleRefetch]);

  // ── Real data: polling fallback / cost refresh, paused when hidden ─
  const hasActive = (snap?.active.length ?? 0) > 0;
  useEffect(() => {
    if (demo) return;
    const every = pollEvery(conn, hasActive);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void refetch();
    }, every);
    const onVis = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetch.current > every) void refetch();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [conn, demo, hasActive, refetch]);

  // No server snapshot (the API was briefly unreachable): fetch one now.
  useEffect(() => {
    if (!initial && !demo) void refetch();
  }, []);

  // ── Demo: replay the synthetic recording through the same path ────
  useEffect(() => {
    if (!demo) return;
    const rec = demoRecording();
    const length = demoLengthMs(rec);
    let loopStart = Date.now();
    applySnapshot(demoSnapshotAt(0, loopStart, rec));
    const t = setInterval(() => {
      let at = Date.now() - loopStart;
      if (at > length) {
        loopStart = Date.now();
        at = 0;
        setLanes({});
      }
      applySnapshot(demoSnapshotAt(at, loopStart, rec));
    }, 400);
    return () => clearInterval(t);
  }, [applySnapshot, demo]);

  const now = useNow(1_000);
  const narrow = useNarrow();
  // Everything below depends on the clock, so render it on the client
  // only; the server pass would disagree on every elapsed timer.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  if (!snap || !mounted) {
    return (
      <Card>
        <p className="m-0 text-[14px] text-ink-2">
          {loadError && mounted ? 'Couldn’t load the live view. Retrying…' : 'Loading the live view…'}
        </p>
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      <ConnectionNote conn={conn} loadError={loadError} orgSlug={orgSlug} projectSlug={projectSlug} />
      <Header snap={snap} now={now} />
      {snap.active.length > 0 ? (
        <section aria-label="Active runs" className="space-y-4">
          {snap.active.map((run) => {
            const lane = lanes[run.id];
            if (!lane) return null;
            return (
              <Lane
                key={run.id}
                run={run}
                lane={lane}
                graphs={graphs}
                now={now}
                vertical={narrow}
                href={demo ? null : `/orgs/${orgSlug}/projects/${projectSlug}/runs/${run.id}`}
                onOpen={openStep}
              />
            );
          })}
        </section>
      ) : (
        <QuietState
          snap={snap}
          now={now}
          demo={demo}
          graphs={graphs}
          orgSlug={orgSlug}
          projectSlug={projectSlug}
          onOpen={openStep}
        />
      )}
      <AgentActivityPanel
        orgSlug={orgSlug}
        projectSlug={projectSlug}
        target={target}
        onClose={() => setTarget(null)}
      />
    </div>
  );
}

function ConnectionNote({
  conn,
  loadError,
  orgSlug,
  projectSlug,
}: {
  conn: Conn;
  loadError: boolean;
  orgSlug: string;
  projectSlug: string;
}) {
  const live = `/orgs/${orgSlug}/projects/${projectSlug}/live`;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11.5px] text-muted">
      {conn === 'demo' ? (
        <>
          <span className="inline-flex items-center gap-2 bg-accent-soft px-[8px] py-[3px] uppercase tracking-[0.06em] text-accent-deep">
            Demo replay
          </span>
          <span>Made-up runs, replayed on a loop. Nothing here is real.</span>
          <Link href={live} className="text-accent underline decoration-dotted">
            Back to the real view
          </Link>
        </>
      ) : conn === 'live' ? (
        <span className="inline-flex items-center gap-2">
          <span className="h-[7px] w-[7px] rounded-full bg-positive animate-live-pulse" aria-hidden />
          Live: updates as they happen
        </span>
      ) : conn === 'polling' ? (
        <span className="inline-flex items-center gap-2">
          <span className="h-[7px] w-[7px] rounded-full bg-warn" aria-hidden />
          {loadError ? 'Can’t reach the server right now. Retrying…' : 'Live stream unavailable, checking for updates every few seconds'}
        </span>
      ) : (
        <span>Connecting…</span>
      )}
    </div>
  );
}

function Header({ snap, now }: { snap: LiveSnapshot; now: number }) {
  const running = snap.active.filter((r) => r.status !== 'pending').length;
  const waiting = snap.active.length - running;
  const queued = snap.queued.total + waiting;
  const cap = snap.spend.dailyCapUsd;
  const pct = cap && cap > 0 ? Math.min(100, (snap.spend.todayUsd / cap) * 100) : null;
  const next = nextScheduledRun(snap.schedule, new Date(now));

  return (
    <section aria-label="Summary" className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <HeadTile label="Running now" value={String(running)} note={running === 1 ? 'run at work' : 'runs at work'} live />
      <HeadTile
        label="Queued"
        value={String(queued)}
        note={
          waiting > 0
            ? `${waiting} waiting for a runner`
            : queued === 1
              ? 'task waiting'
              : 'tasks waiting'
        }
      />
      <HeadTile
        label="Spent today"
        value={usd(snap.spend.todayUsd)}
        note={cap != null ? `of ${usd(cap)} daily cap` : 'no daily cap set'}
        tone={pct != null && pct >= 90 ? 'energy' : undefined}
      >
        {pct != null && (
          <div
            className="mt-2 h-[5px] w-full bg-bg-2"
            role="progressbar"
            aria-label="Share of today's spending cap used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
          >
            <div
              className={clsx('h-full transition-[width] duration-700', pct >= 90 ? 'bg-energy' : 'bg-accent')}
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
      </HeadTile>
      <HeadTile
        label="Next run"
        value={snap.paused ? 'Paused' : next ? until(next.toISOString(), now) : 'Off'}
        note={
          snap.paused
            ? 'runs are paused for this project'
            : next
              ? next.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
              : 'the schedule is off; start runs by hand'
        }
      />
    </section>
  );
}

function HeadTile({
  label,
  value,
  note,
  tone,
  live,
  children,
}: {
  label: string;
  value: string;
  note?: string;
  tone?: 'energy';
  live?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 border border-hair bg-paper px-[16px] py-[14px]">
      <span className="mb-[8px] block font-mono text-[10.5px] uppercase tracking-widest text-muted">
        {label}
      </span>
      <div
        className={clsx(
          'truncate text-[22px] font-medium leading-none tracking-tight sm:text-[26px]',
          tone === 'energy' && 'text-energy-deep',
        )}
        aria-live={live ? 'polite' : undefined}
      >
        {value}
      </div>
      {note && <div className="mt-[6px] truncate text-[12.5px] text-ink-2">{note}</div>}
      {children}
    </div>
  );
}

/** Counts up smoothly to the latest cost instead of jumping. */
function CostTicker({ value }: { value: number }) {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    if (reduced || value <= from.current) {
      from.current = value;
      setShown(value);
      return;
    }
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, (t - start) / 1_200);
      const v = a + (value - a) * (1 - (1 - k) ** 3);
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(tick);
      else from.current = value;
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      from.current = value;
    };
  }, [value, reduced]);
  return <span className="tabular-nums">{usd(shown)}</span>;
}

function nodeStates(lane: LaneState): Record<string, NodeState> {
  const out: Record<string, NodeState> = {};
  for (const r of lane.finished) out[r] = 'done';
  for (const r of lane.skipped) if (!out[r]) out[r] = 'skipped';
  for (const r of lane.failed) out[r] = 'failed';
  if (lane.active) out[lane.active.ref] = 'active';
  return out;
}

/** A step that has begun, so there is activity to show. */
function stepStarted(s: StepTiming): boolean {
  return s.phase !== 'queued' && s.phase !== 'skipped';
}

/** The name a step's agent goes by: its node label in the graph, else from its ref. */
function labelFor(graph: Graph | null, ref: string, kind: string | null): string {
  return graph?.nodes.find((n) => n.ref === ref)?.label ?? agentNode(ref, null, kind).label;
}

/**
 * Every step of a run in order, with how long each took (the running
 * one ticks with the page clock). Collapsed by default: the graph nodes
 * carry the per-agent totals, this shows each attempt.
 */
function StepTimes({
  steps,
  graph,
  now,
  className,
  runId,
  onOpen,
}: {
  steps: StepTiming[];
  graph: Graph | null;
  now: number;
  className?: string;
  /** With `onOpen`, each started step opens its activity panel. */
  runId?: string;
  onOpen?: (target: ActivityTarget) => void;
}) {
  if (steps.length === 0) return null;
  const many = new Set(steps.filter((s) => s.attempt > 1).map((s) => s.ref));
  return (
    <details className={className}>
      <summary className="cursor-pointer select-none font-mono text-[11.5px] text-muted hover:text-ink-2">
        Time per agent ({steps.length} {steps.length === 1 ? 'step' : 'steps'})
      </summary>
      <ol className="m-0 mt-[6px] max-w-[420px] list-none space-y-[2px] p-0 font-mono text-[11.5px]">
        {steps.map((s) => {
          const live = s.phase === 'running' || s.phase === 'paused';
          const name = `${labelFor(graph, s.ref, s.kind)}${many.has(s.ref) ? ` #${s.attempt}` : ''}`;
          const openable = Boolean(onOpen && runId && stepStarted(s));
          return (
            <li key={s.id} className="flex items-baseline gap-3">
              <span
                className={clsx(
                  'min-w-0 flex-1 truncate',
                  s.phase === 'queued' || s.phase === 'skipped' ? 'text-muted' : 'text-ink-2',
                )}
              >
                {openable ? (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => onOpen!({ runId: runId!, stepId: s.id, label: name })}
                    className="max-w-full truncate bg-transparent p-0 text-left font-mono text-inherit underline decoration-dotted underline-offset-2 hover:text-accent"
                  >
                    {name}
                    <span className="sr-only">: show its tool calls</span>
                  </button>
                ) : (
                  name
                )}
                {s.phase === 'failed'
                  ? ' · failed'
                  : s.phase === 'cancelled'
                    ? ' · cancelled'
                    : s.phase === 'paused'
                      ? ' · paused'
                      : ''}
              </span>
              <span
                className={clsx(
                  'shrink-0 tabular-nums',
                  live
                    ? 'text-accent-deep'
                    : s.phase === 'failed'
                      ? 'text-energy-deep'
                      : 'text-ink-2',
                )}
              >
                {s.phase === 'queued' ? 'queued' : stepDuration(s, now)}
              </span>
              <span className="w-[52px] shrink-0 text-right tabular-nums text-muted">
                {s.usd != null && s.phase !== 'skipped' && s.phase !== 'queued' ? usd(s.usd) : ''}
              </span>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function Lane({
  run,
  lane,
  graphs,
  now,
  vertical,
  href,
  onOpen,
}: {
  run: LiveActiveRun;
  lane: LaneState;
  graphs: LiveGraphs;
  now: number;
  vertical: boolean;
  href: string | null;
  onOpen?: (target: ActivityTarget) => void;
}) {
  const graph = useMemo(() => graphForLane(graphs, lane.workflowId, lane.seen), [graphs, lane.workflowId, lane.seen]);
  const states = useMemo(() => nodeStates(lane), [lane]);
  const steps = useMemo(
    () =>
      mergeSteps(
        run.steps,
        lane.steps,
        (ref) => lane.seen.find((x) => x.ref === ref)?.kind ?? null,
      ),
    [run.steps, lane.steps, lane.seen],
  );
  const byAgent = timingsByAgent(steps, now);
  const timings: Record<string, NodeTiming> = {};
  for (const n of graph.nodes) {
    timings[n.ref] = {
      line: nodeTimingLine(byAgent[n.ref], states[n.ref] ?? 'waiting', now, lineMax(vertical)),
      detail: agentTimingDetail(byAgent[n.ref], now),
    };
  }
  const activeNode = lane.active ? graph.nodes.find((n) => n.ref === lane.active!.ref) : undefined;
  // Each agent's node opens its latest step that has begun (the one at
  // work, for the active agent).
  const latestStep = useMemo(() => {
    const out = new Map<string, StepTiming>();
    for (const s of steps) if (stepStarted(s)) out.set(s.ref, s);
    return out;
  }, [steps]);
  const selectable = useMemo(() => {
    const refs = new Set(latestStep.keys());
    if (lane.active?.stepId) refs.add(lane.active.ref);
    return refs;
  }, [latestStep, lane.active]);
  const selectNode = useCallback(
    (ref: string) => {
      if (!onOpen) return;
      const stepId =
        lane.active?.ref === ref && lane.active.stepId
          ? lane.active.stepId
          : latestStep.get(ref)?.id;
      if (!stepId) return;
      const s = steps.find((x) => x.id === stepId);
      const name = labelFor(graph, ref, s?.kind ?? null);
      const attempts = steps.filter((x) => x.ref === ref).length;
      onOpen({
        runId: run.id,
        stepId,
        label: attempts > 1 && s ? `${name} #${s.attempt}` : name,
      });
    },
    [graph, lane.active, latestStep, onOpen, run.id, steps],
  );
  const rawPr = lane.pr ?? (run.pr ? { url: run.pr.url, number: run.pr.number } : null);
  const prHref = safeVcsUrl(rawPr?.url);
  const pr = rawPr && prHref ? { ...rawPr, url: prHref } : null;
  const issueHref = safeVcsUrl(run.issue?.url);
  const title = run.title ?? (lane.active?.ref === 'planner' ? 'Picking the next task' : 'Untitled run');
  const dot = lane.status === 'running' ? 'running' : lane.status === 'pending' ? 'pending' : lane.status.startsWith('paused') ? 'paused' : lane.status === 'failed' ? 'failed' : 'done';
  const startedFrom = run.startedAt ?? run.scheduledAt;

  return (
    <Card className="p-0">
      <article aria-label={title}>
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b border-hair-2 px-[16px] py-[12px] sm:px-[18px]">
          <div className="flex min-w-0 flex-1 items-start gap-[10px]">
            <span className="mt-[7px] shrink-0">
              <StatusDot status={dot} />
            </span>
            <div className="min-w-0">
              <h3 className="m-0 wrap-break-word text-[15px] font-semibold leading-snug tracking-[-0.01em]">
                {href ? (
                  <Link href={href} className="text-ink no-underline hover:underline">
                    {title}
                  </Link>
                ) : (
                  title
                )}
              </h3>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11.5px] text-muted">
                <span title="Time since the run started">
                  {lane.status === 'pending' ? 'queued ' : ''}
                  {elapsed(startedFrom, now)}
                </span>
                <span title="Spent on this run so far" className="text-ink-2">
                  <CostTicker value={run.totalUsd} />
                </span>
                {lane.sendbacks > 0 && (
                  <span title="Times a reviewer sent the work back to the coder">
                    sent back {lane.sendbacks}×
                  </span>
                )}
                <span>{run.trigger === 'manual' ? 'started by hand' : 'scheduled'}</span>
              </div>
            </div>
          </div>
          {issueHref && (
            <a
              href={issueHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 border border-hair px-[8px] py-[4px] font-mono text-[11.5px] text-accent no-underline hover:border-accent"
            >
              Issue{run.issue?.number != null ? ` #${run.issue.number}` : ''}
              <ExternalLink className="h-3 w-3" aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          )}
          {pr && (
            <a
              href={pr.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 border border-hair px-[8px] py-[4px] font-mono text-[11.5px] text-accent no-underline hover:border-accent"
            >
              PR{pr.number != null ? ` #${pr.number}` : ''}
              <ExternalLink className="h-3 w-3" aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          )}
        </div>
        <div className="overflow-x-auto px-[10px] pt-[10px] sm:px-[14px]">
          <AgentGraph
            graph={graph}
            states={states}
            handoff={lane.handoff}
            vertical={vertical}
            timings={timings}
            selectable={onOpen ? selectable : undefined}
            onSelect={onOpen ? selectNode : undefined}
          />
        </div>
        <p className="m-0 min-h-[40px] px-[16px] pb-[12px] pt-[6px] text-[13.5px] text-ink-2 sm:px-[18px]">
          {activeNode ? (
            <>
              <b className="font-semibold text-ink">{activeNode.label}:</b>{' '}
              {lane.activity ?? startingActivity(activeNode.kind)}
            </>
          ) : (
            runStatusLine(lane.status, lane.reason)
          )}
        </p>
        <StepTimes
          steps={steps}
          graph={graph}
          now={now}
          className="px-[16px] pb-[12px] sm:px-[18px]"
          runId={run.id}
          onOpen={onOpen}
        />
      </article>
    </Card>
  );
}

function QuietState({
  snap,
  now,
  demo,
  graphs,
  orgSlug,
  projectSlug,
  onOpen,
}: {
  snap: LiveSnapshot;
  now: number;
  demo: boolean;
  graphs: LiveGraphs;
  orgSlug: string;
  projectSlug: string;
  onOpen?: (target: ActivityTarget) => void;
}) {
  const graph = graphs.defaultWorkflowId
    ? (graphs.byWorkflow[graphs.defaultWorkflowId] ?? null)
    : null;
  const base = `/orgs/${orgSlug}/projects/${projectSlug}`;
  const next = nextScheduledRun(snap.schedule, new Date(now));
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em]">Nothing is running right now</h2>
        <p className="mb-0 mt-2 text-[14px] text-ink-2">
          {snap.paused
            ? 'Runs are paused for this project. Resume them from the project page to let the agents work.'
            : next
              ? `The next scheduled run starts ${until(next.toISOString(), now)}. This page fills in by itself when it does.`
              : 'The schedule is off. Start a run from the Runs page and it will show up here as it happens.'}
        </p>
        {!demo && (
          <p className="mb-0 mt-2 text-[13px] text-muted">
            Want to see what this looks like?{' '}
            <Link href={`${base}/live?demo=1`} className="text-accent underline decoration-dotted">
              Watch a demo replay
            </Link>
            .
          </p>
        )}
      </Card>
      <div className="grid gap-4 md:grid-cols-2">
        <Card className="p-0">
          <h3 className="m-0 border-b border-hair-2 px-[18px] py-[12px] text-[14px] font-semibold">Recently finished</h3>
          {snap.recent.length === 0 ? (
            <p className="m-0 px-[18px] py-[14px] text-[13.5px] text-muted">No finished runs yet.</p>
          ) : (
            <ul className="m-0 list-none divide-y divide-hair-2 p-0">
              {snap.recent.map((r) => (
                <li key={r.id} className="flex items-start gap-3 px-[18px] py-[10px]">
                  <span className="mt-[6px] shrink-0">
                    <StatusDot status={r.status === 'failed' ? 'failed' : r.status === 'done' ? 'done' : 'idle'} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="wrap-break-word text-[13.5px] text-ink">
                      {demo ? (
                        r.title ?? 'Untitled run'
                      ) : (
                        <Link href={`${base}/runs/${r.id}`} className="text-ink no-underline hover:underline">
                          {r.title ?? 'Untitled run'}
                        </Link>
                      )}
                    </div>
                    <div className="mt-[2px] flex flex-wrap gap-x-3 font-mono text-[11px] text-muted">
                      <span>{r.status === 'done' ? 'finished' : r.status}</span>
                      {r.finishedAt && <span>{relativeTime(r.finishedAt)}</span>}
                      <span>{usd(r.totalUsd)}</span>
                      {r.pr && safeVcsUrl(r.pr.url) && (
                        <a
                          href={safeVcsUrl(r.pr.url)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-accent no-underline hover:underline"
                        >
                          PR{r.pr.number != null ? ` #${r.pr.number}` : ''}
                          <span className="sr-only"> (opens in a new tab)</span>
                        </a>
                      )}
                      <IssueLink issue={r.issue} />
                    </div>
                    <StepTimes
                      steps={mergeSteps(r.steps)}
                      graph={graph}
                      now={now}
                      className="mt-[4px]"
                      runId={r.id}
                      onOpen={onOpen}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card className="p-0">
          <h3 className="m-0 border-b border-hair-2 px-[18px] py-[12px] text-[14px] font-semibold">
            Up next{snap.queued.total > 0 ? ` (${snap.queued.total})` : ''}
          </h3>
          {snap.queued.items.length === 0 ? (
            <p className="m-0 px-[18px] py-[14px] text-[13.5px] text-muted">
              No tasks queued. The planner picks its own next step on the next run.
            </p>
          ) : (
            <ol className="m-0 list-none divide-y divide-hair-2 p-0">
              {snap.queued.items.map((q, i) => (
                <li key={q.id} className="flex gap-3 px-[18px] py-[10px] text-[13.5px]">
                  <span className="w-4 shrink-0 font-mono text-[11px] text-muted">{i + 1}</span>
                  <span className="min-w-0 wrap-break-word text-ink">
                    {q.title}
                    {q.issue && (
                      <span className="ml-2 font-mono text-[11px]">
                        <IssueLink issue={q.issue} />
                      </span>
                    )}
                  </span>
                </li>
              ))}
              {snap.queued.total > snap.queued.items.length && (
                <li className="px-[18px] py-[10px] font-mono text-[11.5px] text-muted">
                  and {snap.queued.total - snap.queued.items.length} more
                </li>
              )}
            </ol>
          )}
        </Card>
      </div>
    </div>
  );
}

/** "Issue #n" link to the GitHub issue a task came from (https github.com only). */
function IssueLink({ issue }: { issue?: { url: string; number: number | null } | null }) {
  const href = safeVcsUrl(issue?.url);
  if (!href) return null;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent no-underline hover:underline">
      Issue{issue?.number != null ? ` #${issue.number}` : ''}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
