/**
 * Clearing of old tool results (context-trim.ts): a pure function over
 * the message list, plus the agent setting that turns it on and off.
 */
import { describe, expect, it } from 'vitest';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { AgentDefinition } from '@mergecrew/domain';
import {
  CLEARABLE_TOOL_RESULTS,
  DEFAULT_CONTEXT_TRIM,
  EMPTY_CONTEXT_TRIM_STATE,
  clearedResultStub,
  estimateMessagesTokens,
  resolveContextTrim,
  trimToolResults,
  type ContextTrimOptions,
  type ContextTrimState,
} from '../src/context-trim.js';

// ~1000 tokens of output per read.
const BIG = 'x'.repeat(4000);
const OPTS: ContextTrimOptions = { trigger: 5000, keep: 2, clearAtLeast: 2000 };
const isClearable = (n: string) => CLEARABLE_TOOL_RESULTS.has(n);

/** One assistant turn calling `name`, then its result. */
function turn(
  i: number,
  name: string,
  output: string,
  args: Record<string, unknown> = { path: `src/f${i}.ts` },
) {
  return [
    new AIMessage({
      content: [
        { type: 'thinking', thinking: `t${i}`, signature: `sig${i}` },
        { type: 'tool_use', id: `c${i}`, name, input: args },
      ],
      tool_calls: [{ id: `c${i}`, name, args, type: 'tool_call' }],
    }),
    new ToolMessage({ tool_call_id: `c${i}`, content: output }),
  ];
}

function conversation(turns: BaseMessage[][]): BaseMessage[] {
  return [new SystemMessage('system prompt'), new HumanMessage('the task'), ...turns.flat()];
}

function reads(n: number, from = 0): BaseMessage[][] {
  return Array.from({ length: n }, (_, k) => turn(from + k, 'repo.read_file', BIG));
}

const results = (msgs: BaseMessage[]) =>
  msgs.filter((m): m is ToolMessage => m.getType() === 'tool');
const isStub = (m: BaseMessage) => String(m.content).includes('cleared to save context');

function trim(
  messages: BaseMessage[],
  state: ContextTrimState = EMPTY_CONTEXT_TRIM_STATE,
  opts = OPTS,
) {
  return trimToolResults({ messages, state, options: opts, isClearable });
}

describe('trimToolResults', () => {
  it('returns the same array below the trigger', () => {
    const msgs = conversation(reads(3));
    const r = trim(msgs);
    expect(r.messages).toBe(msgs);
    expect(r.trimmed).toBeUndefined();
    expect(r.state).toBe(EMPTY_CONTEXT_TRIM_STATE);
  });

  it('stubs the oldest reads, keeps the last N and the pairing', () => {
    const msgs = conversation(reads(8)); // ~8000 tokens
    const r = trim(msgs);
    const out = results(r.messages);
    expect(out).toHaveLength(8);
    // Oldest first until back under trigger - clearAtLeast (3000): six go.
    expect(out.map(isStub)).toEqual([true, true, true, true, true, true, false, false]);
    expect(out[0]!.content).toBe(clearedResultStub('repo.read_file', { path: 'src/f0.ts' }));
    expect(out[0]!.content).toBe(
      '[output of repo.read_file(src/f0.ts) cleared to save context; call the tool again if you need it]',
    );
    // Every tool_use still has its result, in place.
    r.messages.forEach((m, i) => {
      if (m.getType() === 'tool') {
        expect((r.messages[i - 1] as AIMessage).tool_calls![0]!.id).toBe(
          (m as ToolMessage).tool_call_id,
        );
      }
    });
    expect(r.trimmed).toMatchObject({ results: 6 });
    expect(r.trimmed!.tokensCleared).toBeGreaterThanOrEqual(OPTS.clearAtLeast);
    // The input is untouched; system, task and assistant turns pass through.
    expect(results(msgs).some(isStub)).toBe(false);
    expect(r.messages[0]).toBe(msgs[0]);
    expect(r.messages[1]).toBe(msgs[1]);
  });

  it('never clears the last `keep` results', () => {
    const msgs = conversation(reads(8));
    const r = trim(msgs, EMPTY_CONTEXT_TRIM_STATE, { trigger: 5000, keep: 6, clearAtLeast: 1000 });
    expect(results(r.messages).map(isStub)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('leaves write-tool results and unknown tools alone', () => {
    const msgs = conversation([
      turn(0, 'repo.write_file', BIG),
      turn(1, 'build.run_unit_tests', BIG, {}),
      ...reads(6, 2),
    ]);
    const r = trim(msgs);
    const out = results(r.messages);
    expect(out[0]!.content).toBe(BIG);
    expect(out[1]!.content).toBe(BIG);
    expect(out.slice(2).map(isStub)).toEqual([true, true, true, true, false, false]);
  });

  it('clears error results of read tools too', () => {
    const msgs = conversation([
      turn(0, 'repo.read_file', JSON.stringify({ error: BIG })),
      ...reads(7, 1),
    ]);
    expect(isStub(results(trim(msgs).messages)[0]!)).toBe(true);
  });

  it('does nothing when less than clearAtLeast can be cleared', () => {
    // Over the trigger, but the clearable reads are mostly in the keep window.
    const msgs = conversation([turn(0, 'repo.write_file', 'w'.repeat(20000)), ...reads(2, 1)]);
    const r = trim(msgs);
    expect(r.messages).toBe(msgs);
    expect(r.trimmed).toBeUndefined();
  });

  it('keeps cleared results cleared and does not trim again until the trigger is crossed again', () => {
    const first = trim(conversation(reads(8)));
    expect(first.trimmed!.results).toBe(6);

    // A few more reads: still under the trigger once the stubs are counted.
    const grown = conversation(reads(9));
    const second = trim(grown, first.state);
    expect(second.trimmed).toBeUndefined();
    expect(second.state).toBe(first.state);
    expect(results(second.messages).map(isStub)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    // Byte-identical prefix: the stubs come out the same every call.
    expect(results(second.messages)[0]!.content).toBe(results(first.messages)[0]!.content);

    // Growing past the trigger again clears the next chunk.
    const third = trim(conversation(reads(12)), second.state);
    expect(third.trimmed!.results).toBeGreaterThan(0);
    const stubs = results(third.messages).map(isStub);
    expect(stubs.slice(0, 6)).toEqual([true, true, true, true, true, true]);
    expect(stubs.slice(-2)).toEqual([false, false]);
  });

  it('uses the reported context size when given', () => {
    const msgs = conversation(reads(3));
    expect(
      trimToolResults({
        messages: msgs,
        state: EMPTY_CONTEXT_TRIM_STATE,
        options: OPTS,
        isClearable,
        contextTokens: 1000,
      }).trimmed,
    ).toBeUndefined();
    const r = trimToolResults({
      messages: msgs,
      state: EMPTY_CONTEXT_TRIM_STATE,
      options: { trigger: 5000, keep: 1, clearAtLeast: 1500 },
      isClearable,
      contextTokens: 9000,
    });
    // Needs ~7000 freed, only two results are clearable: both go.
    expect(r.trimmed!.results).toBe(2);
    expect(r.trimmed!.contextTokens).toBe(9000 - r.trimmed!.tokensCleared);
  });

  it('maps wire tool names back to skill names', () => {
    const msgs = conversation(Array.from({ length: 8 }, (_, i) => turn(i, 'repo_read_file', BIG)));
    const r = trimToolResults({
      messages: msgs,
      state: EMPTY_CONTEXT_TRIM_STATE,
      options: OPTS,
      isClearable,
      toolName: (w) => w.replace(/_/, '.'),
    });
    expect(results(r.messages)[0]!.content).toContain('repo.read_file(src/f0.ts)');
  });

  it('leaves out reasoning after the first cleared result, and keeps it out', () => {
    const msgs = conversation(reads(8));
    const r = trim(msgs);
    const ai = r.messages.filter((m): m is AIMessage => m.getType() === 'ai');
    const hasReasoning = (m: AIMessage) => (m.content as any[]).some((b) => b.type === 'thinking');
    // The first turn's reasoning came before any cleared result.
    expect(ai.map(hasReasoning)).toEqual([true, false, false, false, false, false, false, false]);
    expect(r.trimmed!.reasoningDropped).toBe(7);
    // Tool calls survive.
    expect(ai[3]!.tool_calls![0]!.id).toBe('c3');
    expect((ai[3]!.content as any[]).map((b) => b.type)).toEqual(['tool_use']);

    // Turns produced after the trim keep theirs; the dropped ones stay dropped.
    const next = trim(conversation(reads(9)), r.state);
    const ai2 = next.messages.filter((m): m is AIMessage => m.getType() === 'ai');
    expect(ai2.map(hasReasoning)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  it('estimates tokens as chars / 4', () => {
    expect(estimateMessagesTokens([new HumanMessage('x'.repeat(400))])).toBe(100);
  });
});

describe('contextTrim setting', () => {
  it('is on with the defaults unless turned off', () => {
    expect(resolveContextTrim(undefined)).toEqual(DEFAULT_CONTEXT_TRIM);
    expect(resolveContextTrim(true)).toEqual(DEFAULT_CONTEXT_TRIM);
    expect(resolveContextTrim(false)).toBeNull();
    expect(resolveContextTrim({ keep: 3 })).toEqual({ ...DEFAULT_CONTEXT_TRIM, keep: 3 });
    // A low trigger lowers the default chunk with it.
    expect(resolveContextTrim({ trigger: 30_000 })).toEqual({
      trigger: 30_000,
      keep: 6,
      clearAtLeast: 10_000,
    });
  });

  it('is validated in the agent schema', () => {
    const parse = (contextTrim: unknown) =>
      AgentDefinition.safeParse({ kind: 'Coder', contextTrim });
    expect(parse(undefined).success).toBe(true);
    expect(parse(false).success).toBe(true);
    expect(parse({ trigger: 80_000, keep: 4, clearAtLeast: 30_000 }).success).toBe(true);
    expect(parse({ trigger: 10 }).success).toBe(false);
    expect(parse({ keep: -1 }).success).toBe(false);
    expect(parse({ trigger: 20_000, clearAtLeast: 20_000 }).success).toBe(false);
    expect(parse({ trigger: 60_000, typo: 1 }).success).toBe(false);
    expect(parse('on').success).toBe(false);
  });
});
