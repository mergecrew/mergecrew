import { describe, expect, it } from 'vitest';
import { buildAgentGraphs, graphForLane, FALLBACK_GRAPH } from '../src/lib/live/graph';
import { describeTool, runStatusLine } from '../src/lib/live/activity';
import { applyEvents, emptyLane, laneFromRun, refreshLane } from '../src/lib/live/reduce';
import { DEMO_LIFECYCLE, demoLengthMs, demoRecording, demoSnapshotAt } from '../src/lib/live/demo';
import { elapsed, nextScheduledRun, until, usd } from '../src/lib/live/format';
import type { LiveEvent } from '../src/lib/live/types';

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
