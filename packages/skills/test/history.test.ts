import { describe, expect, it } from 'vitest';
import type {
  RunHistoryEvent,
  RunHistoryHit,
  RunHistorySearchParams,
  RunHistoryStore,
  RunHistoryToolCall,
} from '@mergecrew/db';
import {
  DEFAULT_MERGECREW_YAML,
  STOCK_SKILL_SIDE_EFFECTS,
  agentKindMayUseSkill,
  lifecycleSkillWarnings,
} from '@mergecrew/domain';
import { findStockSkill } from '../src/catalog.js';
import {
  HISTORY_READ_DEFAULT_CHARS,
  HISTORY_SEARCH_DEFAULT_LIMIT,
  HISTORY_SNIPPET_MAX_CHARS,
  createHistorySkills,
  parseHistoryRef,
  parseSince,
} from '../src/stock/history.js';
import type { AnySkill, SkillExecutionContext } from '../src/types.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const RUN = '33333333-3333-4333-8333-333333333333';
const OTHER_RUN = '44444444-4444-4444-8444-444444444444';
const STEP = '55555555-5555-4555-8555-555555555555';
const TC = '66666666-6666-4666-8666-666666666666';
const COMMENT = '77777777-7777-4777-8777-777777777777';
const GH_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function ctx(over: Partial<SkillExecutionContext> = {}): SkillExecutionContext {
  return {
    organizationId: ORG,
    projectId: PROJECT,
    runId: RUN,
    abortSignal: new AbortController().signal,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    adapters: {},
    ...over,
  };
}

function event(
  n: number,
  payload: unknown = { n },
  runId: string | null = OTHER_RUN,
): RunHistoryEvent {
  return {
    eventId: uuid(n),
    seq: String(n),
    runId,
    agentStepId: STEP,
    changesetId: null,
    type: n === 5 ? 'CHANGESET_TESTS_FAILED' : 'AGENT_STEP_COMPLETED',
    actor: { kind: 'agent', id: STEP, agentKind: 'QA' },
    payload,
    occurredAt: new Date(Date.UTC(2026, 10, 1, 0, n)),
  };
}

interface FakeStore extends RunHistoryStore {
  calls: Array<{ method: string; args: any }>;
}

function fakeStore(
  data: {
    hits?: RunHistoryHit[];
    events?: RunHistoryEvent[];
    toolCall?: RunHistoryToolCall | null;
  } = {},
): FakeStore {
  const calls: FakeStore['calls'] = [];
  const events = data.events ?? Array.from({ length: 10 }, (_, i) => event(i + 1));
  return {
    calls,
    async search(p: RunHistorySearchParams) {
      calls.push({ method: 'search', args: p });
      return data.hits ?? [];
    },
    async eventWindow(p) {
      calls.push({ method: 'eventWindow', args: p });
      const i = events.findIndex((e) => e.eventId === p.eventId);
      if (i < 0) return null;
      const from = Math.max(0, i - p.before);
      const to = Math.min(events.length, i + p.after + 1);
      return {
        anchorIndex: i - from,
        events: events.slice(from, to),
        hasMoreBefore: from > 0,
        hasMoreAfter: to < events.length,
      };
    },
    async runEvents(p) {
      calls.push({ method: 'runEvents', args: p });
      if (p.runId !== OTHER_RUN) return null;
      return { total: events.length, events: events.slice(p.offset, p.offset + p.limit) };
    },
    async toolCall(p) {
      calls.push({ method: 'toolCall', args: p });
      return data.toolCall ?? null;
    },
    async commentThread(p) {
      calls.push({ method: 'commentThread', args: p });
      if (p.id !== COMMENT) return null;
      return [
        {
          id: COMMENT,
          changesetId: 'cs-1',
          runId: OTHER_RUN,
          parentId: null,
          filePath: 'src/a.ts',
          lineRange: { start: 3, end: 4 },
          body: 'Please keep the retry loop bounded.',
          resolved: true,
          createdAt: new Date(Date.UTC(2026, 10, 2)),
        },
      ];
    },
    async describe(p) {
      calls.push({ method: 'describe', args: p });
      return {
        runs: 3,
        events: 40,
        toolCalls: 120,
        comments: 2,
        firstEventAt: new Date(Date.UTC(2026, 9, 1)),
        lastEventAt: new Date(Date.UTC(2026, 10, 1)),
        eventTypes: [{ type: 'RUN_COMPLETED', count: 3 }],
        agentKinds: [{ kind: 'Coder', steps: 3 }],
      };
    },
  };
}

function skills(store: RunHistoryStore): Record<string, AnySkill> {
  return Object.fromEntries(createHistorySkills(store).map((s) => [s.name, s]));
}

function hit(over: Partial<RunHistoryHit>): RunHistoryHit {
  return {
    source: 'events',
    id: uuid(5),
    seq: '5',
    runId: OTHER_RUN,
    agentStepId: STEP,
    agentKind: 'QA',
    kind: 'CHANGESET_TESTS_FAILED',
    isError: null,
    occurredAt: new Date(Date.UTC(2026, 10, 1)),
    rank: 0.5,
    snippet: 'checkout **test** failed',
    ...over,
  };
}

describe('history skills: registration and policy', () => {
  it('are stock read skills with the history.read capability', () => {
    for (const name of ['history.search', 'history.read', 'history.describe']) {
      const s = findStockSkill(name);
      expect(s, name).toBeDefined();
      expect(s!.sideEffectClass).toBe('read');
      expect(s!.capabilities).toEqual(['history.read']);
      expect(STOCK_SKILL_SIDE_EFFECTS[name]).toBe('read');
    }
  });

  it('read-only agent kinds may be given them through the lifecycle', () => {
    for (const kind of ['Planner', 'Reviewer', 'PM', 'Discovery', 'QA', 'Coder']) {
      expect(agentKindMayUseSkill(kind, { name: 'history.search', sideEffectClass: 'read' })).toBe(
        true,
      );
    }
    const warnings = lifecycleSkillWarnings({
      agents: {
        planner: {
          kind: 'Planner',
          skills: ['history.search', 'history.read', 'history.describe'],
        },
      } as any,
      skills: {},
    });
    expect(warnings).toEqual([]);
  });

  it('are opt-in: the default lifecycle does not bind them', () => {
    expect(DEFAULT_MERGECREW_YAML).not.toContain('history.');
  });
});

describe('history.search', () => {
  it('searches the calling project only and returns stable refs', async () => {
    const store = fakeStore({
      hits: [
        hit({}),
        hit({
          source: 'tool_calls',
          id: TC,
          seq: '7',
          kind: 'build.run_unit_tests',
          isError: true,
          runId: RUN,
        }),
        hit({
          source: 'comments',
          id: COMMENT,
          seq: null,
          agentStepId: null,
          agentKind: null,
          kind: 'REVIEW_COMMENT',
        }),
      ],
    });
    const r = await skills(store)['history.search']!.execute(
      { query: '"test failed" checkout', agentKind: 'QA', since: '2026-10-01' },
      ctx(),
    );
    const args = store.calls[0]!.args as RunHistorySearchParams;
    expect(args.organizationId).toBe(ORG);
    expect(args.projectId).toBe(PROJECT);
    expect(args.limit).toBe(HISTORY_SEARCH_DEFAULT_LIMIT);
    expect(args.agentKind).toBe('QA');
    expect(args.since?.toISOString()).toBe('2026-10-01T00:00:00.000Z');

    const hits = (r.output as any).hits;
    expect(hits.map((h: any) => h.ref)).toEqual([
      `event:${uuid(5)}`,
      `toolcall:${TC}`,
      `comment:${COMMENT}`,
    ]);
    expect(hits[0]).toMatchObject({
      source: 'events',
      seq: '5',
      runId: OTHER_RUN,
      kind: 'CHANGESET_TESTS_FAILED',
    });
    expect(hits[0].currentRun).toBeUndefined();
    expect(hits[1]).toMatchObject({
      agentStepId: STEP,
      sequence: 7,
      isError: true,
      currentRun: true,
    });
    expect(hits[0].at).toBe('2026-11-01T00:00:00.000Z');
    // Every ref parses back.
    for (const h of hits) expect(() => parseHistoryRef(h.ref)).not.toThrow();
  });

  it('caps snippets and redacts secrets in them', async () => {
    const store = fakeStore({
      hits: [hit({ snippet: `token ${GH_TOKEN} ` + 'word '.repeat(500) })],
    });
    const r = await skills(store)['history.search']!.execute({ query: 'token' }, ctx());
    const out = r.output as any;
    const snippet = out.hits[0].snippet as string;
    expect(snippet.length).toBeLessThanOrEqual(HISTORY_SNIPPET_MAX_CHARS);
    expect(snippet).not.toContain(GH_TOKEN);
    expect(snippet).toContain('[redacted:github_token]');
  });

  it('says what to try when nothing matches', async () => {
    const r = await skills(fakeStore())['history.search']!.execute({ query: 'nothing' }, ctx());
    expect((r.output as any).hits).toEqual([]);
    expect((r.output as any).note).toMatch(/No matches/);
  });

  it.each([
    [{}, /query is required/],
    [{ query: '   ' }, /query is required/],
    [{ query: 'x'.repeat(501) }, /longer than 500/],
    [{ query: 'x', limit: 0 }, /limit must be an integer from 1 to 25/],
    [{ query: 'x', limit: 26 }, /limit must be an integer from 1 to 25/],
    [{ query: 'x', limit: 2.5 }, /limit must be an integer/],
    [{ query: 'x', sources: ['events', 'secrets'] }, /sources must be a list/],
    [{ query: 'x', eventTypes: ['run failed'] }, /eventTypes/],
    [{ query: 'x', runId: 'not-a-uuid' }, /runId must be a run id/],
    [{ query: 'x', since: 'yesterday' }, /since must be/],
  ])('rejects bad input %j', async (input, message) => {
    const store = fakeStore();
    await expect(skills(store)['history.search']!.execute(input, ctx())).rejects.toThrow(message);
    expect(store.calls).toEqual([]);
  });

  it('refuses to run without a project in the context', async () => {
    await expect(
      skills(fakeStore())['history.search']!.execute({ query: 'x' }, ctx({ projectId: '' })),
    ).rejects.toThrow(/no project/);
  });
});

describe('parseHistoryRef / parseSince', () => {
  it('parses every reference form', () => {
    expect(parseHistoryRef(`event:${uuid(1)}`)).toEqual({ kind: 'event', id: uuid(1) });
    expect(parseHistoryRef(`run:${RUN}`)).toEqual({ kind: 'run', id: RUN });
    expect(parseHistoryRef(`toolcall:${TC}`)).toEqual({ kind: 'toolcall', id: TC });
    expect(parseHistoryRef(`toolcall:${STEP}:12`)).toEqual({
      kind: 'toolcall_seq',
      agentStepId: STEP,
      sequence: 12,
    });
    expect(parseHistoryRef(` comment:${COMMENT} `)).toEqual({ kind: 'comment', id: COMMENT });
    expect(parseHistoryRef(`event:${uuid(1).toUpperCase()}`)).toEqual({
      kind: 'event',
      id: uuid(1),
    });
  });

  it.each([
    '',
    'event:',
    'event:123',
    `event:${uuid(1)}:3`,
    `file:${uuid(1)}`,
    `toolcall:${STEP}:-1`,
    42,
  ])('rejects %j', (ref) => {
    expect(() => parseHistoryRef(ref)).toThrow(/not a history reference/);
  });

  it('reads relative and absolute times', () => {
    const now = new Date('2026-12-06T12:00:00Z');
    expect(parseSince('7d', now)?.toISOString()).toBe('2026-11-29T12:00:00.000Z');
    expect(parseSince('6h', now)?.toISOString()).toBe('2026-12-06T06:00:00.000Z');
    expect(parseSince('2026-11-30T08:00:00Z', now)?.toISOString()).toBe('2026-11-30T08:00:00.000Z');
    expect(parseSince(undefined, now)).toBeUndefined();
  });
});

describe('history.read: tool calls', () => {
  const bigOutput = {
    output: { stdout: 'x'.repeat(50_000), token: GH_TOKEN },
    brief: 'tests failed',
  };
  const call: RunHistoryToolCall = {
    id: TC,
    runId: OTHER_RUN,
    agentStepId: STEP,
    agentKind: 'QA',
    sequence: 4,
    skillName: 'build.run_unit_tests',
    input: { filter: 'checkout' },
    output: bigOutput,
    isError: false,
    startedAt: new Date(Date.UTC(2026, 10, 1)),
    finishedAt: new Date(Date.UTC(2026, 10, 1, 0, 1)),
  };

  it('pages a long output with an explicit continuation', async () => {
    const store = fakeStore({ toolCall: call });
    const read = skills(store)['history.read']!;
    const full = JSON.stringify(bigOutput, null, 2).replace(GH_TOKEN, '[redacted:github_token]');

    const first = (await read.execute({ ref: `toolcall:${TC}` }, ctx())).output as any;
    expect(store.calls[0]!.args).toEqual({ organizationId: ORG, projectId: PROJECT, id: TC });
    expect(first).toMatchObject({
      ref: `toolcall:${TC}`,
      skill: 'build.run_unit_tests',
      sequence: 4,
      offset: 0,
      totalChars: full.length,
      truncated: true,
      nextOffset: HISTORY_READ_DEFAULT_CHARS,
    });
    expect(first.output).toBe(full.slice(0, HISTORY_READ_DEFAULT_CHARS));
    expect(first.note).toContain(`"offset": ${HISTORY_READ_DEFAULT_CHARS}`);

    let offset = first.nextOffset as number;
    let text = first.output as string;
    for (let i = 0; i < 5 && offset !== undefined; i++) {
      const page = (await read.execute({ ref: `toolcall:${TC}`, offset, maxChars: 60_000 }, ctx()))
        .output as any;
      expect(page.output.length).toBeLessThanOrEqual(60_000);
      text += page.output;
      offset = page.nextOffset;
      if (!page.truncated) expect(page.nextOffset).toBeUndefined();
    }
    expect(text).toBe(full);
    expect(text).not.toContain(GH_TOKEN);
  });

  it('reports redactions and looks up by agent step + sequence', async () => {
    const small = { ...call, output: { output: { token: GH_TOKEN }, brief: 'ok' } };
    const store = fakeStore({ toolCall: small });
    const out = (await skills(store)['history.read']!.execute({ ref: `toolcall:${STEP}:4` }, ctx()))
      .output as any;
    expect(store.calls[0]!.args).toEqual({
      organizationId: ORG,
      projectId: PROJECT,
      agentStepId: STEP,
      sequence: 4,
    });
    expect(out.truncated).toBe(false);
    expect(out.redacted).toBe(1);
    expect(out.output).toContain('[redacted:github_token]');
  });

  it('errors on unknown ids and bad sizes', async () => {
    const read = skills(fakeStore({ toolCall: null }))['history.read']!;
    await expect(read.execute({ ref: `toolcall:${TC}` }, ctx())).rejects.toThrow(/no tool call/);
    await expect(read.execute({ ref: `toolcall:${TC}`, maxChars: 999 }, ctx())).rejects.toThrow(
      /maxChars/,
    );
    await expect(read.execute({ ref: `toolcall:${TC}`, maxChars: 60_001 }, ctx())).rejects.toThrow(
      /maxChars/,
    );
    await expect(read.execute({ ref: `toolcall:${TC}`, offset: -1 }, ctx())).rejects.toThrow(
      /offset/,
    );
    await expect(read.execute({ ref: 'nope' }, ctx())).rejects.toThrow(/not a history reference/);
  });
});

describe('history.read: events, runs and comments', () => {
  it('returns the event with its neighbours, oldest first', async () => {
    const store = fakeStore();
    const out = (await skills(store)['history.read']!.execute({ ref: `event:${uuid(5)}` }, ctx()))
      .output as any;
    expect(store.calls[0]!.args).toMatchObject({
      organizationId: ORG,
      projectId: PROJECT,
      eventId: uuid(5),
      before: 3,
      after: 3,
    });
    expect(out.events.map((e: any) => e.seq)).toEqual(['2', '3', '4', '5', '6', '7', '8']);
    expect(out.events[3]).toMatchObject({
      ref: `event:${uuid(5)}`,
      type: 'CHANGESET_TESTS_FAILED',
      actor: 'agent:QA',
      payload: { n: 5 },
    });
    expect(out).toMatchObject({
      kind: 'events',
      runId: OTHER_RUN,
      agentKind: 'QA',
      hasMoreBefore: true,
      hasMoreAfter: true,
    });
    expect(out.truncated).toBeUndefined();
  });

  it('cuts long payloads in a window and stops at maxChars, nearest events first', async () => {
    const events = Array.from({ length: 10 }, (_, i) => event(i + 1, { log: 'y'.repeat(9_000) }));
    const out = (
      await skills(fakeStore({ events }))['history.read']!.execute(
        { ref: `event:${uuid(5)}`, before: 4, after: 4, maxChars: 10_000 },
        ctx(),
      )
    ).output as any;
    expect(JSON.stringify(out.events).length).toBeLessThanOrEqual(10_000 + 200);
    expect(out.truncated).toBe(true);
    const anchor = out.events.find((e: any) => e.seq === '5');
    expect(anchor.payloadText.length).toBe(4_000);
    expect(anchor.payloadTruncated.continueWith).toEqual({
      ref: `event:${uuid(5)}`,
      before: 0,
      after: 0,
      offset: 4_000,
    });
    // Kept events are contiguous around the anchor.
    const seqs = out.events.map((e: any) => Number(e.seq));
    expect(seqs).toContain(5);
    expect(Math.max(...seqs) - Math.min(...seqs)).toBe(seqs.length - 1);
  });

  it('pages one event payload by offset when read alone', async () => {
    const events = [event(1, { plan: 'p'.repeat(30_000) })];
    const read = skills(fakeStore({ events }))['history.read']!;
    const first = (await read.execute({ ref: `event:${uuid(1)}`, before: 0, after: 0 }, ctx()))
      .output as any;
    expect(first.events).toHaveLength(1);
    expect(first.events[0].payloadText.length).toBe(HISTORY_READ_DEFAULT_CHARS);
    const next = first.events[0].payloadTruncated.continueWith;
    const second = (await read.execute(next, ctx())).output as any;
    const text = JSON.stringify({ plan: 'p'.repeat(30_000) }, null, 2);
    expect(first.events[0].payloadText + second.events[0].payloadText).toBe(text);
    expect(second.events[0].payloadTruncated.nextOffset).toBeUndefined();
  });

  it('pages a run by event offset', async () => {
    const read = skills(fakeStore())['history.read']!;
    const first = (await read.execute({ ref: `run:${OTHER_RUN}`, limit: 4 }, ctx())).output as any;
    expect(first).toMatchObject({
      kind: 'run',
      totalEvents: 10,
      offset: 0,
      truncated: true,
      nextOffset: 4,
    });
    expect(first.events.map((e: any) => e.seq)).toEqual(['1', '2', '3', '4']);
    expect(first.note).toContain(`"offset": 4`);
    const last = (await read.execute({ ref: `run:${OTHER_RUN}`, offset: 8, limit: 4 }, ctx()))
      .output as any;
    expect(last.events.map((e: any) => e.seq)).toEqual(['9', '10']);
    expect(last.truncated).toBe(false);
    await expect(read.execute({ ref: `run:${RUN}` }, ctx())).rejects.toThrow(/no run/);
  });

  it('reads a comment thread', async () => {
    const out = (
      await skills(fakeStore())['history.read']!.execute({ ref: `comment:${COMMENT}` }, ctx())
    ).output as any;
    expect(out).toMatchObject({ kind: 'comment_thread', runId: OTHER_RUN });
    expect(out.comments[0]).toMatchObject({
      ref: `comment:${COMMENT}`,
      filePath: 'src/a.ts',
      resolved: true,
    });
  });

  it('redacts secrets in event payloads', async () => {
    const events = [event(1, { message: `push failed with ${GH_TOKEN}` })];
    const out = (
      await skills(fakeStore({ events }))['history.read']!.execute(
        { ref: `event:${uuid(1)}` },
        ctx(),
      )
    ).output as any;
    expect(JSON.stringify(out)).not.toContain(GH_TOKEN);
    expect(out.redacted).toBe(1);
  });
});

describe('history.describe', () => {
  it('summarises the project history', async () => {
    const store = fakeStore();
    const out = (await skills(store)['history.describe']!.execute({}, ctx())).output as any;
    expect(store.calls[0]!.args).toEqual({ organizationId: ORG, projectId: PROJECT });
    expect(out).toMatchObject({
      runs: 3,
      events: 40,
      toolCalls: 120,
      reviewComments: 2,
      from: '2026-10-01T00:00:00.000Z',
    });
    expect(out.refs).toContain('toolcall:<tool call id>');
  });
});
