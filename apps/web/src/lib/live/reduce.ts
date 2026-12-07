/**
 * Live lane state (#957): fold a run's trimmed timeline events into
 * "who is working, on what, and what just moved where". Pure, so the
 * same code drives the real SSE feed, the snapshot catch-up and the
 * demo replay, and is unit tested against recorded fixtures.
 */
import type { LiveActiveRun, LiveEvent } from './types';
import { describeTool, startingActivity } from './activity';

export type LaneStatus =
  | 'pending'
  | 'running'
  | 'paused_rate_limit'
  | 'paused_gate'
  | 'paused_budget'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface Handoff {
  /** Increments on every handoff; the UI animates when it changes. */
  seq: number;
  from: string;
  to: string;
  kind: 'handoff' | 'sendback';
  at: string;
}

/** What the event feed says about one step; the snapshot fills in the rest. */
export interface StepSeen {
  ref: string;
  status: 'running' | 'done' | 'failed' | 'skipped';
  startedAt: string | null;
  finishedAt: string | null;
}

export interface LaneState {
  runId: string;
  status: LaneStatus;
  workflowId: string | null;
  /** The agent at work right now, if any. */
  active: { ref: string; stepId: string | null; since: string } | null;
  /** What the active agent is doing, in plain words (no agent name). */
  activity: string | null;
  /** Agents seen in this run, in first-seen order, with their kind when known. */
  seen: Array<{ ref: string; kind: string | null }>;
  /** Refs that finished at least one step / were skipped / failed a step. */
  finished: string[];
  skipped: string[];
  failed: string[];
  /** Times a reviewer sent the work back to the coder. */
  sendbacks: number;
  handoff: Handoff | null;
  pr: { url: string; number: number | null } | null;
  /** Failure or pause reason for the run, when the feed gave one. */
  reason: string | null;
  lastEventAt: string | null;
  /** Step id → its start/finish as the feed reported them. */
  steps: Record<string, StepSeen>;
  /** Internal: step id → agent ref, last finished ref, dedupe window. */
  stepRef: Record<string, string>;
  lastRef: string | null;
  pendingSendback: boolean;
  lastToolAt: string | null;
  ids: string[];
}

const ID_WINDOW = 400;

function asStatus(s: string): LaneStatus {
  const all: LaneStatus[] = [
    'pending',
    'running',
    'paused_rate_limit',
    'paused_gate',
    'paused_budget',
    'done',
    'failed',
    'cancelled',
  ];
  return (all as string[]).includes(s) ? (s as LaneStatus) : 'running';
}

export function emptyLane(runId: string, status = 'running'): LaneState {
  return {
    runId,
    status: asStatus(status),
    workflowId: null,
    active: null,
    activity: null,
    seen: [],
    finished: [],
    skipped: [],
    failed: [],
    sendbacks: 0,
    handoff: null,
    pr: null,
    reason: null,
    lastEventAt: null,
    steps: {},
    stepRef: {},
    lastRef: null,
    pendingSendback: false,
    lastToolAt: null,
    ids: [],
  };
}

const addUnique = (list: string[], v: string) => (list.includes(v) ? list : [...list, v]);

function noteSeen(lane: LaneState, ref: string, kind: string | null): LaneState['seen'] {
  const i = lane.seen.findIndex((s) => s.ref === ref);
  if (i === -1) return [...lane.seen, { ref, kind }];
  if (kind && !lane.seen[i]!.kind) {
    const next = lane.seen.slice();
    next[i] = { ref, kind };
    return next;
  }
  return lane.seen;
}

/** Start (or pass through) an agent; records the handoff that led here. */
function enter(lane: LaneState, ref: string, at: string): LaneState {
  const from = lane.active?.ref ?? lane.lastRef;
  if (!from || from === ref) return { ...lane, pendingSendback: false };
  return {
    ...lane,
    sendbacks: lane.pendingSendback ? lane.sendbacks + 1 : lane.sendbacks,
    pendingSendback: false,
    handoff: {
      seq: (lane.handoff?.seq ?? 0) + 1,
      from,
      to: ref,
      kind: lane.pendingSendback ? 'sendback' : 'handoff',
      at,
    },
  };
}

function noteStep(
  lane: LaneState,
  stepId: string | null,
  next: Partial<StepSeen> & { ref: string },
): LaneState['steps'] {
  if (!stepId) return lane.steps;
  const prev = lane.steps[stepId];
  return {
    ...lane.steps,
    [stepId]: {
      status: prev?.status ?? 'running',
      startedAt: prev?.startedAt ?? null,
      finishedAt: prev?.finishedAt ?? null,
      ...next,
    },
  };
}

function kindOf(lane: LaneState, ref: string): string | null {
  return lane.seen.find((s) => s.ref === ref)?.kind ?? null;
}

/**
 * Apply one event. Duplicates (same id) are ignored, and so is a tool
 * call older than the newest one already applied (a snapshot refresh
 * can carry an older "latest tool call" than the stream delivered).
 */
export function applyEvent(prev: LaneState, e: LiveEvent): LaneState {
  if (prev.ids.includes(e.id)) return prev;
  if (e.type === 'AGENT_TOOL_CALL' && prev.lastToolAt && e.at < prev.lastToolAt) return prev;
  let lane: LaneState = {
    ...prev,
    ids: prev.ids.length >= ID_WINDOW ? [...prev.ids.slice(-ID_WINDOW + 1), e.id] : [...prev.ids, e.id],
    lastEventAt: !prev.lastEventAt || e.at > prev.lastEventAt ? e.at : prev.lastEventAt,
  };
  const stepRef = e.stepId ? lane.stepRef[e.stepId] : undefined;

  switch (e.type) {
    case 'RUN_STARTED':
    case 'RUN_RESUMED':
      return { ...lane, status: 'running', reason: null };
    case 'RUN_PAUSED_RATE_LIMIT':
      return { ...lane, status: 'paused_rate_limit', reason: e.p.reason ?? null };
    case 'RUN_PAUSED_GATE':
    case 'GATE_REACHED':
      return { ...lane, status: 'paused_gate', active: null, activity: null };
    case 'RUN_PAUSED_BUDGET':
      return { ...lane, status: 'paused_budget', reason: e.p.reason ?? null };
    case 'RUN_COMPLETED':
      return { ...lane, status: 'done', active: null, activity: null };
    case 'RUN_FAILED':
      return { ...lane, status: 'failed', active: null, activity: null, reason: e.p.reason ?? lane.reason };
    case 'RUN_CANCELLED':
      return { ...lane, status: 'cancelled', active: null, activity: null };
    case 'WORKFLOW_STARTED':
      return { ...lane, status: lane.status === 'pending' ? 'running' : lane.status, workflowId: e.p.workflowId ?? lane.workflowId };
    case 'AGENT_STEP_STARTED':
    case 'AGENT_STEP_RECOVERED': {
      const ref = e.p.agentRef ?? stepRef;
      if (!ref) return lane;
      lane = enter(lane, ref, e.at);
      const kind = e.agentKind ?? kindOf(lane, ref);
      return {
        ...lane,
        status: 'running',
        seen: noteSeen(lane, ref, kind),
        stepRef: e.stepId ? { ...lane.stepRef, [e.stepId]: ref } : lane.stepRef,
        steps:
          e.type === 'AGENT_STEP_STARTED'
            ? noteStep(lane, e.stepId, {
                ref,
                status: 'running',
                startedAt: e.at,
                finishedAt: null,
              })
            : lane.steps,
        active: { ref, stepId: e.stepId, since: e.at },
        // Null until we know the kind; the UI falls back to startingActivity(node kind).
        activity: kind ? startingActivity(kind) : null,
      };
    }
    case 'AGENT_STEP_SKIPPED': {
      const ref = e.p.agentRef ?? stepRef;
      if (!ref) return lane;
      lane = enter(lane, ref, e.at);
      return {
        ...lane,
        seen: noteSeen(lane, ref, e.agentKind),
        skipped: addUnique(lane.skipped, ref),
        steps: noteStep(lane, e.stepId, { ref, status: 'skipped', finishedAt: e.at }),
        active: null,
        activity: null,
        lastRef: ref,
      };
    }
    case 'SANDBOX_STARTED':
      return lane.active ? { ...lane, activity: 'starting its workspace' } : lane;
    case 'AGENT_TOOL_CALL': {
      const ref = stepRef ?? lane.active?.ref;
      if (!ref) return { ...lane, lastToolAt: e.at };
      const activity = describeTool(e.p.name, e.p.brief, e.p.isError);
      const active =
        lane.active?.ref === ref ? lane.active : { ref, stepId: e.stepId, since: e.at };
      return {
        ...lane,
        status: 'running',
        seen: noteSeen(lane, ref, e.agentKind),
        active,
        activity,
        lastToolAt: e.at,
      };
    }
    case 'PLAN_PROPOSED':
      return lane.active ? { ...lane, activity: 'wrote the plan' } : lane;
    case 'PLANNER_DIRECTIONS_PROPOSED':
      return lane.active ? { ...lane, activity: 'suggested a few directions for you to pick from' } : lane;
    case 'REVIEW_APPROVED':
      return lane.active ? { ...lane, activity: 'approved the changes' } : lane;
    case 'REVIEW_CHANGES_REQUESTED':
      return {
        ...lane,
        pendingSendback: true,
        activity: lane.active ? 'asked for changes' : lane.activity,
      };
    case 'REVIEW_LOOP_EXHAUSTED':
      return { ...lane, pendingSendback: false };
    case 'AGENT_STEP_COMPLETED':
    case 'AGENT_STEP_FAILED': {
      const ref = stepRef ?? lane.active?.ref;
      if (!ref) return lane;
      const isActive = lane.active?.ref === ref;
      return {
        ...lane,
        finished: addUnique(lane.finished, ref),
        failed: e.type === 'AGENT_STEP_FAILED' ? addUnique(lane.failed, ref) : lane.failed,
        steps: noteStep(lane, e.stepId, {
          ref,
          status: e.type === 'AGENT_STEP_FAILED' ? 'failed' : 'done',
          finishedAt: e.at,
        }),
        active: isActive ? null : lane.active,
        activity: isActive ? null : lane.activity,
        lastRef: ref,
      };
    }
    case 'CHANGESET_OPENED':
    case 'BRANCH_UPDATE_STARTED':
      return e.p.prUrl ? { ...lane, pr: { url: e.p.prUrl, number: e.p.prNumber ?? null } } : lane;
    case 'BRANCH_UPDATE_PUSHED':
      return lane.active ? { ...lane, activity: 'pushed the updated branch' } : lane;
    default:
      return lane;
  }
}

export function applyEvents(lane: LaneState, events: LiveEvent[]): LaneState {
  let next = lane;
  for (const e of events) next = applyEvent(next, e);
  return next;
}

/** A lane built from a snapshot's active run and its event tail. */
export function laneFromRun(run: LiveActiveRun): LaneState {
  const lane = applyEvents(emptyLane(run.id, run.status), run.events);
  // The run row is the authority on status; the tail may predate a pause.
  const status = asStatus(run.status);
  return {
    ...lane,
    status: lane.status === 'done' || lane.status === 'failed' || lane.status === 'cancelled' ? lane.status : status,
    pr: lane.pr ?? (run.pr ? { url: run.pr.url, number: run.pr.number } : null),
  };
}

/**
 * Catch a live lane up with a fresh snapshot: apply only events at or
 * after the newest one the lane has, so an older tail never rewinds it.
 */
export function refreshLane(lane: LaneState, run: LiveActiveRun): LaneState {
  const fresh = run.events.filter((e) => !lane.lastEventAt || e.at >= lane.lastEventAt);
  const next = applyEvents(lane, fresh);
  const status = asStatus(run.status);
  const terminal = next.status === 'done' || next.status === 'failed' || next.status === 'cancelled';
  return {
    ...next,
    status: terminal ? next.status : status,
    pr: next.pr ?? (run.pr ? { url: run.pr.url, number: run.pr.number } : null),
  };
}
