import { describe, expect, it } from 'vitest';
import {
  activityUrl,
  editAsDiff,
  ioSections,
  looksLikeDiff,
  mergeActivity,
  shortDuration,
  stepOutputView,
  tokens,
  toolSummary,
  verdictLabel,
  type ActivityToolCall,
  type StepActivity,
} from '../src/lib/agent-activity';

function call(sequence: number, overrides: Partial<ActivityToolCall> = {}): ActivityToolCall {
  return {
    id: `tc-${sequence}`,
    sequence,
    name: 'repo.read_file',
    input: { path: `src/f${sequence}.ts` },
    inputTruncated: false,
    output: { brief: `read src/f${sequence}.ts` },
    outputTruncated: false,
    isError: false,
    sideEffectClass: 'read',
    startedAt: '2026-01-01T10:00:00.000Z',
    finishedAt: '2026-01-01T10:00:01.000Z',
    durationMs: 1000,
    ...overrides,
  };
}

function activity(overrides: Partial<StepActivity> = {}): StepActivity {
  return {
    step: {
      id: 's1',
      runId: 'r1',
      kind: 'Coder',
      agentRef: 'coder',
      status: 'running',
      live: true,
      startedAt: '2026-01-01T10:00:00.000Z',
      finishedAt: null,
      failureReason: null,
      usd: 0.1,
      modelCalls: 2,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    toolCalls: [],
    lastSequence: 0,
    hasMore: false,
    output: null,
    outputTruncated: false,
    transcript: 'pending',
    messages: [],
    messagesOmitted: 0,
    ...overrides,
  };
}

describe('activityUrl', () => {
  it('builds the proxied URL, with afterSequence when polling', () => {
    expect(activityUrl('acme', 'web', 'r1', 's1')).toBe(
      '/api/v1/orgs/acme/projects/web/runs/r1/steps/s1/activity',
    );
    expect(activityUrl('acme', 'web', 'r1', 's1', 7)).toBe(
      '/api/v1/orgs/acme/projects/web/runs/r1/steps/s1/activity?afterSequence=7',
    );
  });
});

describe('mergeActivity', () => {
  it('appends new tool calls once, in sequence order, and takes the newer step', () => {
    const a = activity({ toolCalls: [call(1), call(2)], lastSequence: 2 });
    const b = activity({
      step: { ...a.step, status: 'done', live: false },
      toolCalls: [call(2), call(3)],
      lastSequence: 3,
      transcript: 'available',
      messages: [{ text: 'Done.', truncated: false }],
    });
    const out = mergeActivity(a, b);
    expect(out.toolCalls.map((t) => t.sequence)).toEqual([1, 2, 3]);
    expect(out.lastSequence).toBe(3);
    expect(out.step.live).toBe(false);
    expect(out.messages).toHaveLength(1);
  });

  it('keeps lastSequence when a poll brings nothing new', () => {
    const a = activity({ toolCalls: [call(1)], lastSequence: 1 });
    const out = mergeActivity(a, activity({ lastSequence: 1 }));
    expect(out.toolCalls).toHaveLength(1);
    expect(out.lastSequence).toBe(1);
  });

  it('starts over for a different step', () => {
    const a = activity({ toolCalls: [call(1)] });
    const b = activity({ step: { ...a.step, id: 's2' } });
    expect(mergeActivity(a, b).toolCalls).toEqual([]);
  });
});

describe('toolSummary', () => {
  it('uses the path for file tools', () => {
    expect(toolSummary(call(1))).toBe('src/f1.ts');
    expect(
      toolSummary(
        call(1, {
          name: 'repo.edit_file',
          input: { path: 'a.ts', old_string: 'x', new_string: 'y' },
        }),
      ),
    ).toBe('a.ts');
  });

  it('uses the query for searches', () => {
    expect(toolSummary(call(1, { name: 'repo.search', input: { query: 'cartTotal' } }))).toBe(
      'cartTotal',
    );
    expect(toolSummary(call(1, { name: 'web.search', input: { query: 'react 19 release' } }))).toBe(
      'react 19 release',
    );
  });

  it('uses the command from the brief for build tools', () => {
    expect(
      toolSummary(
        call(1, {
          name: 'build.run_typecheck',
          input: {},
          output: { brief: 'type check: pnpm tsc --noEmit (exit=0)' },
        }),
      ),
    ).toBe('pnpm tsc --noEmit (exit=0)');
  });

  it('uses the message for commits and the url for fetches', () => {
    expect(
      toolSummary(call(1, { name: 'repo.git.commit', input: { message: 'fix: total\n\nbody' } })),
    ).toBe('fix: total body');
    expect(
      toolSummary(call(1, { name: 'web.fetch_url', input: { url: 'https://example.com/a' } })),
    ).toBe('https://example.com/a');
  });

  it('falls back to the brief, then nothing', () => {
    expect(
      toolSummary(call(1, { name: 'deploy.dev', input: {}, output: { brief: 'deployed' } })),
    ).toBe('deployed');
    expect(toolSummary(call(1, { name: 'deploy.dev', input: {}, output: null }))).toBeNull();
  });

  it('keeps it to one short line', () => {
    const s = toolSummary(call(1, { name: 'repo.search', input: { query: 'x'.repeat(300) } }))!;
    expect(s.length).toBeLessThanOrEqual(120);
    expect(s.endsWith('…')).toBe(true);
  });
});

describe('ioSections', () => {
  it('pretty-prints small objects as one JSON block', () => {
    expect(ioSections({ path: 'a.ts', limit: 10 })).toEqual([
      { kind: 'json', label: null, text: JSON.stringify({ path: 'a.ts', limit: 10 }, null, 2) },
    ]);
  });

  it('lifts multi-line strings into their own blocks, one level deep', () => {
    const out = ioSections({ brief: 'ok', output: { exitCode: 1, stdout: 'line 1\nline 2' } });
    expect(out[0]).toEqual({
      kind: 'json',
      label: null,
      text: JSON.stringify({ brief: 'ok', output: { exitCode: 1 } }, null, 2),
    });
    expect(out[1]).toEqual({ kind: 'text', label: 'output.stdout', text: 'line 1\nline 2' });
  });

  it('marks unified diffs', () => {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b';
    expect(ioSections({ diff })).toEqual([{ kind: 'diff', label: 'diff', text: diff }]);
    expect(ioSections(diff)).toEqual([{ kind: 'diff', label: null, text: diff }]);
  });

  it('returns nothing for null', () => {
    expect(ioSections(null)).toEqual([]);
  });
});

describe('looksLikeDiff', () => {
  it('needs a hunk header or a git diff line', () => {
    expect(looksLikeDiff('@@ -1,2 +1,3 @@\n a\n+b')).toBe(true);
    expect(looksLikeDiff('--- just a markdown rule\ntext')).toBe(false);
    expect(looksLikeDiff('plain text')).toBe(false);
  });
});

describe('editAsDiff', () => {
  it('turns an edit into diff lines', () => {
    expect(
      editAsDiff(
        call(1, {
          name: 'repo.edit_file',
          input: { path: 'a.ts', old_string: 'x\ny', new_string: 'z' },
        }),
      ),
    ).toBe('--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,1 @@\n-x\n-y\n+z');
  });

  it('is null for other tools', () => {
    expect(editAsDiff(call(1))).toBeNull();
  });
});

describe('stepOutputView', () => {
  it('shows a plan as markdown', () => {
    expect(stepOutputView({ planMarkdown: '## Goal\nShip' })).toEqual({
      type: 'markdown',
      title: 'Plan',
      markdown: '## Goal\nShip',
      rest: null,
    });
  });

  it('shows a review with its requested changes', () => {
    expect(
      stepOutputView({
        verdict: 'request_changes',
        reasoning: 'Missing tests',
        requestedChanges: ['Add a test', ''],
      }),
    ).toEqual({
      type: 'review',
      verdict: 'request_changes',
      reasoning: 'Missing tests',
      requestedChanges: ['Add a test'],
    });
  });

  it('shows plain text and falls back to JSON', () => {
    expect(stepOutputView('All done.')).toEqual({ type: 'text', text: 'All done.' });
    expect(stepOutputView({ intentsQueued: 2 })).toEqual({
      type: 'json',
      text: JSON.stringify({ intentsQueued: 2 }, null, 2),
    });
    expect(stepOutputView(null)).toBeNull();
    expect(stepOutputView({})).toBeNull();
  });
});

describe('small formatters', () => {
  it('labels verdicts', () => {
    expect(verdictLabel('approve')).toEqual({ label: 'Approved', tone: 'positive' });
    expect(verdictLabel('request_changes').tone).toBe('negative');
  });

  it('formats durations and token counts', () => {
    expect(shortDuration(820)).toBe('820ms');
    expect(shortDuration(4200)).toBe('4.2s');
    expect(shortDuration(185_000)).toBe('3m 05s');
    expect(shortDuration(null)).toBe('');
    expect(tokens(950)).toBe('950');
    expect(tokens(12_345)).toBe('12k');
    expect(tokens(2_500_000)).toBe('2.5M');
  });
});
