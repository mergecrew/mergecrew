import { describe, expect, it } from 'vitest';
import { buildAgentGraphs, graphForLane, FALLBACK_GRAPH } from '../src/lib/live/graph';
import { describeTool, runStatusLine } from '../src/lib/live/activity';
import { applyEvents, emptyLane, laneFromRun, refreshLane } from '../src/lib/live/reduce';
import { DEMO_LIFECYCLE, demoLengthMs, demoRecording, demoSnapshotAt } from '../src/lib/live/demo';
import { duration, elapsed, nextScheduledRun, until, usd } from '../src/lib/live/format';
import {
  agentTimingDetail,
  mergeSteps,
  nodeTimingLine,
  stepDuration,
  timingsByAgent,
} from '../src/lib/live/timing';
import type { LiveEvent, LiveStep } from '../src/lib/live/types';

let n = 0;
function ev(type: string, extra: Partial<LiveEvent> = {}, at?: string): LiveEvent {
  n += 1;
  return {
    id: `e${n}`,
    runId: 'r1',
    type,
    at: at ?? new Date(Date.UTC(2026, 0, 1, 10, 0, n)).toISOString(),
    stepId: null,
    agentKind: null,
    p: {},
    ...extra,
  };
}

describe('buildAgentGraphs', () => {
  it('draws the lifecycle agents in order with handoff and send-back edges', () => {
    const g = buildAgentGraphs(DEMO_LIFECYCLE);
    const wf = g.byWorkflow['multi-agent']!;
    expect(g.defaultWorkflowId).toBe('multi-agent');
    expect(wf.nodes.map((x) => [x.ref, x.kind, x.label, x.sub, x.conditional])).toEqual([
      ['planner', 'Planner', 'Planner', null, false],
      ['coder', 'Coder', 'Coder', null, false],
      ['reviewer', 'Reviewer', 'Reviewer', null, false],
      ['security_reviewer', 'Reviewer', 'Security reviewer', 'Reviewer', true],
    ]);
    expect(wf.edges).toEqual([
      { from: 'planner', to: 'coder', kind: 'handoff' },
      { from: 'coder', to: 'reviewer', kind: 'handoff' },
      { from: 'reviewer', to: 'security_reviewer', kind: 'handoff' },
      { from: 'reviewer', to: 'coder', kind: 'sendback' },
      { from: 'security_reviewer', to: 'coder', kind: 'sendback' },
    ]);
  });

  it('prefers the biggest workflow and falls back to the stock trio', () => {
    const g = buildAgentGraphs({
      lifecycle: { workflows: [{ id: 'solo', agents: ['coder'] }, { id: 'team', agents: ['planner', 'coder'] }] },
    });
    expect(g.defaultWorkflowId).toBe('team');
    expect(graphForLane(buildAgentGraphs(null), null, [])).toBe(FALLBACK_GRAPH);
  });

  it('appends agents a run used that the lifecycle no longer lists', () => {
    const g = buildAgentGraphs(DEMO_LIFECYCLE);
    const lane = graphForLane(g, 'multi-agent', [
      { ref: 'coder', kind: 'Coder' },
      { ref: 'docs_writer', kind: 'DocWriter' },
    ]);
    expect(lane.nodes.map((x) => x.ref)).toEqual(['planner', 'coder', 'reviewer', 'security_reviewer', 'docs_writer']);
    expect(lane.nodes[4]).toMatchObject({ kind: 'DocWriter', label: 'Docs writer' });
  });
});

describe('describeTool', () => {
  it('says what the agent is doing in plain words', () => {
    expect(describeTool('repo.edit_file', 'edited src/vans/transit.ts (1 replacement)')).toBe(
      'editing src/vans/transit.ts',
    );
    expect(describeTool('repo.read_file', 'read src/a.ts lines 1-40 of 90')).toBe('reading src/a.ts');
    expect(describeTool('repo.write_file', 'wrote src/a.test.ts')).toBe('writing src/a.test.ts');
    expect(describeTool('repo.delete_file', 'deleted src/tmpprobe.test.ts')).toBe(
      'deleting src/tmpprobe.test.ts',
    );
    expect(describeTool('repo.delete_file', 'deleted 3 files')).toBe('deleting files');
    expect(describeTool('repo.move_file', 'moved src/a.ts to src/b.ts')).toBe('moving src/a.ts');
    expect(describeTool('web.search', '')).toBe('searching the web');
    expect(describeTool('web.fetch_url', '200 https://www.example.com/a/b')).toBe('reading a page on example.com');
    expect(describeTool('web.search', '3 results')).toBe('searching the web');
    expect(describeTool('web.fetch', 'fetched')).toBe('reading a web page');
    expect(describeTool('repo.git.commit', 'commit 8c308b7 fix: a thing')).toBe('committing “fix: a thing”');
    expect(describeTool('repo.search', '2 hits')).toBe('searching the code');
    expect(describeTool('custom.thing', 'x')).toBe('using custom.thing');
    expect(describeTool('repo.edit_file', 'nope', true)).toBe('editing files (that failed, trying again)');
  });

  it('explains runs with no agent at work', () => {
    expect(runStatusLine('pending')).toMatch(/waiting/i);
    expect(runStatusLine('paused_gate')).toMatch(/approval/i);
    expect(runStatusLine('failed', 'budget')).toBe('Failed: budget');
  });
});

describe('lane reducer', () => {
  const step = (ref: string, id: string) => [
    ev('AGENT_STEP_STARTED', { stepId: id, p: { agentRef: ref } }),
  ];

  it('tracks the active agent, its activity, handoffs and send-backs', () => {
    let lane = applyEvents(emptyLane('r1', 'pending'), [
      ev('RUN_STARTED'),
      ev('WORKFLOW_STARTED', { p: { workflowId: 'multi-agent' } }),
      ...step('planner', 's1'),
    ]);
    expect(lane).toMatchObject({ status: 'running', workflowId: 'multi-agent', active: { ref: 'planner' }, handoff: null });
    expect(lane.activity).toBeNull(); // kind unknown yet: UI says "reading the task"

    lane = applyEvents(lane, [
      ev('AGENT_TOOL_CALL', { stepId: 's1', agentKind: 'Planner', p: { name: 'web.search' } }),
    ]);
    expect(lane.activity).toBe('searching the web');
    expect(lane.seen).toEqual([{ ref: 'planner', kind: 'Planner' }]);

    lane = applyEvents(lane, [
      ev('AGENT_STEP_COMPLETED', { stepId: 's1' }),
      ...step('coder', 's2'),
      ev('AGENT_TOOL_CALL', { stepId: 's2', agentKind: 'Coder', p: { name: 'repo.edit_file', brief: 'edited src/x.ts' } }),
    ]);
    expect(lane.handoff).toMatchObject({ seq: 1, from: 'planner', to: 'coder', kind: 'handoff' });
    expect(lane.activity).toBe('editing src/x.ts');
    expect(lane.finished).toEqual(['planner']);

    lane = applyEvents(lane, [
      ev('AGENT_STEP_COMPLETED', { stepId: 's2' }),
      ...step('reviewer', 's3'),
      ev('REVIEW_CHANGES_REQUESTED', { stepId: 's3', agentKind: 'Reviewer' }),
      ev('AGENT_STEP_COMPLETED', { stepId: 's3' }),
      ...step('coder', 's4'),
    ]);
    expect(lane.handoff).toMatchObject({ seq: 3, from: 'reviewer', to: 'coder', kind: 'sendback' });
    expect(lane.sendbacks).toBe(1);

    lane = applyEvents(lane, [
      ev('CHANGESET_OPENED', { p: { prUrl: 'https://github.com/o/r/pull/9', prNumber: 9 } }),
      ev('AGENT_STEP_COMPLETED', { stepId: 's4' }),
      ev('AGENT_STEP_SKIPPED', { stepId: 's5', p: { agentRef: 'security_reviewer' } }),
      ev('RUN_COMPLETED'),
    ]);
    expect(lane).toMatchObject({ status: 'done', active: null, pr: { number: 9 } });
    expect(lane.skipped).toEqual(['security_reviewer']);
    expect(lane.handoff).toMatchObject({ from: 'coder', to: 'security_reviewer', kind: 'handoff' });
    // Each step's start and finish, as the feed reported them.
    expect(Object.keys(lane.steps)).toEqual(['s1', 's2', 's3', 's4', 's5']);
    expect(lane.steps.s4).toMatchObject({ ref: 'coder', status: 'done' });
    expect(lane.steps.s4!.startedAt! < lane.steps.s4!.finishedAt!).toBe(true);
    expect(lane.steps.s5).toMatchObject({
      ref: 'security_reviewer',
      status: 'skipped',
      startedAt: null,
    });
  });

  it('ignores duplicate events and older tool calls from a refresh', () => {
    const start = ev('AGENT_STEP_STARTED', { stepId: 's1', p: { agentRef: 'coder' } }, '2026-01-01T10:00:00.000Z');
    const newer = ev('AGENT_TOOL_CALL', { stepId: 's1', p: { name: 'repo.edit_file', brief: 'edited b.ts' } }, '2026-01-01T10:00:20.000Z');
    const older = ev('AGENT_TOOL_CALL', { stepId: 's1', p: { name: 'repo.read_file', brief: 'read a.ts' } }, '2026-01-01T10:00:10.000Z');
    const lane = applyEvents(emptyLane('r1'), [start, newer, newer, older]);
    expect(lane.activity).toBe('editing b.ts');
    expect(lane.ids).toEqual([start.id, newer.id]);
  });

  it('refreshes from a snapshot without rewinding', () => {
    const base = {
      id: 'r1',
      status: 'running',
      scheduledAt: '',
      startedAt: null,
      finishedAt: null,
      trigger: 'scheduled',
      title: 't',
      totalUsd: 0,
      pr: null,
    };
    const e1 = ev('AGENT_STEP_STARTED', { stepId: 's1', p: { agentRef: 'planner' } });
    const e2 = ev('AGENT_STEP_COMPLETED', { stepId: 's1' });
    const e3 = ev('AGENT_STEP_STARTED', { stepId: 's2', p: { agentRef: 'coder' } });
    const lane = laneFromRun({ ...base, events: [e1] });
    const next = refreshLane(lane, {
      ...base,
      status: 'paused_rate_limit',
      pr: { url: 'https://github.com/o/r/pull/1', number: 1, title: null },
      events: [e1, e2, e3],
    });
    expect(next.active?.ref).toBe('coder');
    expect(next.handoff).toMatchObject({ from: 'planner', to: 'coder' });
    expect(next.status).toBe('paused_rate_limit');
    expect(next.pr?.number).toBe(1);
  });
});

describe('demo replay', () => {
  const rec = demoRecording();

  it('is deterministic, ordered and synthetic', () => {
    expect(demoRecording()).toEqual(rec);
    for (let i = 1; i < rec.length; i++) expect(rec[i]!.ms).toBeGreaterThanOrEqual(rec[i - 1]!.ms);
    for (const r of rec) if (r.event.p.prUrl) expect(r.event.p.prUrl).toMatch(/^https:\/\/github\.com\/example\//);
  });

  it('replays every run to completion through the reducer', () => {
    const t0 = Date.UTC(2026, 0, 1);
    const lanes = new Map<string, ReturnType<typeof emptyLane>>();
    let maxConcurrent = 0;
    let sawSpecialistSendback = false;
    for (let ms = 0; ms <= demoLengthMs(rec); ms += 500) {
      const snap = demoSnapshotAt(ms, t0, rec);
      maxConcurrent = Math.max(maxConcurrent, snap.active.length);
      for (const run of snap.active) {
        const prev = lanes.get(run.id);
        const lane = prev ? refreshLane(prev, run) : laneFromRun(run);
        if (lane.handoff?.kind === 'sendback' && lane.handoff.from === 'security_reviewer') sawSpecialistSendback = true;
        lanes.set(run.id, lane);
      }
    }
    expect(maxConcurrent).toBeGreaterThanOrEqual(5);
    expect(sawSpecialistSendback).toBe(true);
    expect(lanes.size).toBe(5);
    for (const lane of lanes.values()) {
      expect(lane.status).toBe('done');
      expect(lane.pr).not.toBeNull();
    }
    expect(lanes.get('demo-run-2')!.sendbacks).toBe(1);
    expect(lanes.get('demo-run-1')!.skipped).toEqual(['security_reviewer']);
    const end = demoSnapshotAt(demoLengthMs(rec), t0, rec);
    expect(end.active).toHaveLength(0);
    expect(end.recent.length).toBe(5);
    expect(end.spend.todayUsd).toBeGreaterThan(18.4);
    // Demo snapshots list steps the way the API does, with timings and cost.
    const r1 = end.recent.find((r) => r.id === 'demo-run-1')!;
    expect(r1.steps!.map((x) => [x.ref, x.status])).toEqual([
      ['planner', 'done'],
      ['coder', 'done'],
      ['reviewer', 'done'],
      ['security_reviewer', 'skipped'],
    ]);
    expect(r1.steps![1]!.usd).toBeGreaterThan(0);
  });
});

describe('agent timings', () => {
  const T = (m: number, s = 0) => new Date(Date.UTC(2026, 0, 1, 10, m, s)).toISOString();
  const now = Date.UTC(2026, 0, 1, 10, 30, 0);
  const st = (o: Partial<LiveStep> & Pick<LiveStep, 'id' | 'ref' | 'status'>): LiveStep => ({
    kind: o.ref,
    attempt: 1,
    startedAt: null,
    finishedAt: null,
    usd: 0,
    ...o,
  });
  // Planner → Coder → Reviewer sends back → Coder (running), specialist skipped, reviewer queued.
  const steps: LiveStep[] = [
    st({
      id: 'p',
      ref: 'planner',
      status: 'done',
      startedAt: T(0),
      finishedAt: T(2, 10),
      usd: 0.2,
    }),
    st({
      id: 'c1',
      ref: 'coder',
      status: 'done',
      startedAt: T(2, 15),
      finishedAt: T(12, 20),
      usd: 0.9,
    }),
    st({
      id: 'r1',
      ref: 'reviewer',
      status: 'done',
      startedAt: T(12, 25),
      finishedAt: T(15, 30),
      usd: 0.3,
    }),
    st({
      id: 'sec',
      ref: 'security_reviewer',
      status: 'skipped',
      startedAt: T(15, 31),
      finishedAt: T(15, 32),
    }),
    st({ id: 'c2', ref: 'coder', status: 'running', startedAt: T(28, 55), usd: 0.05 }),
    st({ id: 'r2', ref: 'reviewer', status: 'pending' }),
  ];

  it('formats a duration like the run timer', () => {
    expect(duration(42_000)).toBe('42s');
    expect(duration(185_000)).toBe('3m 05s');
    expect(duration(3_720_000)).toBe('1h 02m');
    expect(duration(-5)).toBe('0s');
    expect(duration(Number.NaN)).toBe('—');
  });

  it('times finished steps, ticks the running one and leaves queued ones blank', () => {
    const merged = mergeSteps(steps);
    const by = (id: string) => merged.find((x) => x.id === id)!;
    expect(stepDuration(by('p'), now)).toBe('2m 10s');
    expect(stepDuration(by('c2'), now)).toBe('1m 05s');
    expect(stepDuration(by('c2'), now + 10_000)).toBe('1m 15s');
    expect(stepDuration(by('r2'), now)).toBe('—');
    expect(stepDuration(by('sec'), now)).toBe('skipped');
    expect(merged.map((x) => [x.id, x.phase, x.attempt])).toEqual([
      ['p', 'done', 1],
      ['c1', 'done', 1],
      ['r1', 'done', 1],
      ['sec', 'skipped', 1],
      ['c2', 'running', 2],
      ['r2', 'queued', 2],
    ]);
  });

  it('totals an agent over its attempts and fits the node line', () => {
    const by = timingsByAgent(mergeSteps(steps), now);
    expect(by.coder).toMatchObject({
      ran: 2,
      totalMs: (10 * 60 + 5 + 65) * 1000,
      current: { id: 'c2' },
    });
    expect(by.coder!.usd).toBeCloseTo(0.95);
    expect(nodeTimingLine(by.planner, 'done', now, 22)).toBe('✓ 2m 10s · $0.20');
    expect(nodeTimingLine(by.coder, 'active', now, 22)).toBe('working 1m 05s · #2');
    expect(nodeTimingLine(by.coder, 'done', now, 30)).toBe('✓ 11m 10s ×2 · $0.95');
    expect(nodeTimingLine(by.security_reviewer, 'skipped', now, 22)).toBe('skipped');
    expect(nodeTimingLine(by.reviewer, 'failed', now, 22)).toBe('failed 3m 05s · $0.30');
    // Cost is dropped first when the line is too long for the node.
    expect(nodeTimingLine(by.coder, 'done', now, 16)).toBe('✓ 11m 10s ×2');
    // Nothing to time yet: the node keeps its usual line.
    expect(nodeTimingLine(undefined, 'waiting', now, 22)).toBeNull();
    expect(nodeTimingLine({ ...by.reviewer!, ran: 0 }, 'done', now, 22)).toBeNull();
    expect(agentTimingDetail(by.coder, now)).toBe(
      '#1 10m 05s ($0.90), #2 running 1m 05s ($0.05), total 11m 10s ($0.95)',
    );
    expect(agentTimingDetail(by.planner, now)).toBe('2m 10s ($0.20)');
  });

  it('lets the live feed run ahead of the snapshot', () => {
    const snapshot = [
      st({ id: 'p', ref: 'planner', status: 'running', startedAt: T(0), usd: 0.1 }),
      st({ id: 'c1', ref: 'coder', status: 'pending' }),
    ];
    const merged = mergeSteps(
      snapshot,
      {
        p: { ref: 'planner', status: 'done', startedAt: T(0), finishedAt: T(2) },
        c1: { ref: 'coder', status: 'running', startedAt: T(2, 5), finishedAt: null },
        c9: { ref: 'docs', status: 'running', startedAt: T(3), finishedAt: null },
      },
      (ref) => (ref === 'docs' ? 'DocWriter' : null),
    );
    expect(merged.map((x) => [x.id, x.phase, x.startedAt, x.usd])).toEqual([
      ['p', 'done', T(0), 0.1],
      ['c1', 'running', T(2, 5), 0],
      ['c9', 'running', T(3), null],
    ]);
    expect(merged[2]!.kind).toBe('DocWriter');
    // A finished snapshot row is never reopened by an older feed entry.
    const done = mergeSteps(
      [st({ id: 'p', ref: 'planner', status: 'done', startedAt: T(0), finishedAt: T(2) })],
      {
        p: { ref: 'planner', status: 'running', startedAt: T(0), finishedAt: null },
      },
    );
    expect(done[0]!.phase).toBe('done');
  });

  it('handles API versions without steps', () => {
    expect(mergeSteps(undefined)).toEqual([]);
    expect(timingsByAgent([], now)).toEqual({});
  });
});

describe('format', () => {
  it('formats money, elapsed and countdowns', () => {
    const now = Date.UTC(2026, 0, 1, 12);
    expect(usd(3.456)).toBe('$3.46');
    expect(elapsed(new Date(now - 42_000).toISOString(), now)).toBe('42s');
    expect(elapsed(new Date(now - 185_000).toISOString(), now)).toBe('3m 05s');
    expect(elapsed(new Date(now - 3_720_000).toISOString(), now)).toBe('1h 02m');
    expect(until(new Date(now + 47 * 60_000).toISOString(), now)).toBe('in 47m');
    expect(until(new Date(now + 190 * 60_000).toISOString(), now)).toBe('in 3h 10m');
  });

  it('works out the next scheduled run', () => {
    const now = new Date(Date.UTC(2026, 0, 1, 12, 10));
    const s = { enabled: true, cron: '0 * * * *', timezone: 'UTC', nextFireAt: null };
    expect(nextScheduledRun(s, now)?.toISOString()).toBe('2026-01-01T13:00:00.000Z');
    expect(nextScheduledRun({ ...s, nextFireAt: '2026-01-01T12:30:00.000Z' }, now)?.toISOString()).toBe(
      '2026-01-01T12:30:00.000Z',
    );
    expect(nextScheduledRun({ ...s, enabled: false }, now)).toBeNull();
    expect(nextScheduledRun({ ...s, cron: 'nonsense' }, now)).toBeNull();
    expect(nextScheduledRun(null, now)).toBeNull();
  });
});
