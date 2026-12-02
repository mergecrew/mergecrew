/**
 * Synthetic run fixtures for the run Story. The shapes match what
 * `/runs/:id/full` returns (tool-call outputs are `{ brief, output }` or
 * `{ error }`, step inputs carry `agentRef`), but every value is made up.
 */
import type { StoryAgentStep, StoryInput, StoryToolCall } from '../../src/lib/run-story/types';

let seq = 0;
const T0 = Date.parse('2026-01-05T10:00:00Z');

export function call(
  skillName: string,
  input: Record<string, unknown>,
  output: unknown,
  opts: { isError?: boolean; at?: number } = {},
): StoryToolCall {
  seq++;
  const at = new Date(T0 + (opts.at ?? seq) * 1000).toISOString();
  return {
    id: `call-${seq}`,
    sequence: seq,
    skillName,
    input,
    output,
    isError: opts.isError ?? false,
    startedAt: at,
    finishedAt: at,
  };
}

export const ok = (brief: string, output: unknown) => ({ brief, output });
export const err = (error: string) => ({ error });

export function read(path: string, totalLines = 120) {
  return call(
    'repo.read_file',
    { path },
    ok(`read ${path} lines 1-${totalLines} of ${totalLines}`, {
      content: '…',
      startLine: 1,
      endLine: totalLines,
      totalLines,
    }),
  );
}

export function edit(path: string, oldString: string, newString: string) {
  return call(
    'repo.edit_file',
    { path, old_string: oldString, new_string: newString },
    ok(`edited ${path} (1 replacement)`, {
      path,
      replacements: 1,
    }),
  );
}

export function step(
  id: string,
  agentKind: string,
  agentRef: string,
  minute: number,
  rest: Partial<StoryAgentStep> = {},
): StoryAgentStep {
  return {
    id,
    agentKind,
    status: 'done',
    input: { agentRef, workflowRunId: 'wf-1' },
    output: null,
    failureReason: null,
    startedAt: new Date(T0 + minute * 60_000).toISOString(),
    finishedAt: new Date(T0 + (minute + 2) * 60_000).toISOString(),
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalUsdEstimate: 0.5,
    modelTurns: [],
    toolCalls: [],
    ...rest,
  };
}

const PLAN = `# Plan

The cart total ignores discounts on bundles. I'll fix the total and add a test. I couldn't run the tests.

## Files to touch

- \`src/cart/total.ts\`: apply **bundle** discounts before tax.
- \`src/cart/total.test.ts\` (new): cover bundles. Keep it small.
  - nested detail that is not a key point
- \`docs/cart.md\`: document the rule.
`;

/** A finished run: plan → code → review asks for changes → code again → approve, PR opened. */
export function reviewedRun(): StoryInput {
  seq = 0;
  const planner = step('s-plan', 'Planner', 'planner', 0, {
    totalUsdEstimate: 0.4,
    output: { planMarkdown: PLAN },
    toolCalls: [
      call(
        'repo.list_paths',
        { dir: 'src/cart' },
        ok('3 paths', { paths: ['src/cart/a.ts', 'src/cart/b.ts', 'src/cart/c.ts'] }),
      ),
      read('src/cart/total.ts'),
      read('src/cart/total.ts'),
      read('src/cart/bundle.ts'),
      read('src/cart/tax.ts'),
      call('repo.search', { query: 'applyDiscount' }, ok('2 hits', { matches: [{}, {}] })),
      call(
        'repo.search',
        { query: '(?i)bundle', regex: true },
        err('Invalid regular expression: /(?i)bundle/m: Invalid group'),
        { isError: true },
      ),
      call('web.search', { query: 'bundle discount rounding rules' }, ok('5 results', {})),
    ],
  });
  const coder1 = step('s-code-1', 'Coder', 'coder', 3, {
    totalUsdEstimate: 1.2,
    output: 'I fixed the total and added a test.\n\nNext steps: run the tests.',
    toolCalls: [
      read('src/cart/total.ts'),
      edit(
        'src/cart/total.ts',
        'const a = 1;\nconst b = 2;\nreturn a;',
        'const a = 1;\nconst b = 2;\nconst c = 3;\nreturn a + c;',
      ),
      edit('src/cart/total.ts', 'x', 'y'),
      call(
        'repo.write_file',
        { path: 'src/cart/total.test.ts', content: 'line1\nline2\nline3\n' },
        ok('wrote src/cart/total.test.ts', { path: 'src/cart/total.test.ts', bytes: 18 }),
      ),
      call(
        'repo.edit_file',
        { path: 'src/cart/tax.ts', old_string: 'q', new_string: 'r' },
        err(
          'repo.edit_file: old_string appears 3 times in src/cart/tax.ts; add surrounding lines to make it unique or set replace_all',
        ),
        { isError: true },
      ),
      call(
        'web.fetch_url',
        { url: 'https://example.com/docs/discounts' },
        ok('200 https://example.com/docs/discounts', {
          status: 200,
          body: '<html>',
          truncated: false,
        }),
      ),
      call(
        'web.fetch_url',
        { url: 'https://docs.example.org/a' },
        ok('200 https://docs.example.org/a', { status: 200, body: '', truncated: false }),
      ),
      call(
        'web.fetch_url',
        { url: 'https://docs.example.org/big.pdf' },
        err('response too large'),
        { isError: true },
      ),
      call(
        'repo.git.commit',
        { type: 'fix', scope: 'cart', message: 'apply bundle discounts before tax' },
        ok('commit abc1234 fix(cart): apply bundle discounts before tax', {
          sha: 'abc1234def5678',
          branch: 'mergecrew/run-1',
          message: 'fix(cart): apply bundle discounts before tax',
        }),
      ),
    ],
  });
  const reviewer1 = step('s-review-1', 'Reviewer', 'reviewer', 6, {
    totalUsdEstimate: 0.3,
    output: {
      verdict: 'request_changes',
      reasoning:
        'The total is fixed. The test misses the **empty** cart. Everything else matches the plan.',
      requestedChanges: ['Add a test for an empty cart in `src/cart/total.test.ts`.'],
    },
  });
  const coder2 = step('s-code-2', 'Coder', 'coder', 8, {
    totalUsdEstimate: 0.6,
    output: 'Added the empty-cart test.',
    toolCalls: [
      edit('src/cart/total.test.ts', 'line3', 'line3\nline4'),
      call(
        'repo.git.commit',
        { message: 'test(cart): cover the empty cart' },
        ok('commit 9f8e7d6 test(cart): cover the empty cart', {
          sha: '9f8e7d6c5b4a',
          branch: 'mergecrew/run-1',
          message: 'test(cart): cover the empty cart',
        }),
      ),
    ],
  });
  const reviewer2 = step('s-review-2', 'Reviewer', 'reviewer', 10, {
    totalUsdEstimate: 0.25,
    output: { verdict: 'approve', reasoning: 'Looks good now.', requestedChanges: [] },
  });
  const specialist = step('s-review-sec', 'Reviewer', 'source-checker', 11, {
    totalUsdEstimate: 0,
    output: { skipped: true, skipReason: 'no files under docs/ changed' },
  });
  return {
    run: {
      id: '0f0e0d0c-0000-4000-8000-000000000001',
      status: 'done',
      startedAt: new Date(T0).toISOString(),
      finishedAt: new Date(T0 + 12 * 60_000 + 30_000).toISOString(),
      metadata: { manual: false },
    },
    workflows: [
      {
        id: 'wf-1',
        workflowId: 'multi-agent',
        status: 'done',
        startedAt: new Date(T0).toISOString(),
        finishedAt: new Date(T0 + 12 * 60_000).toISOString(),
        // Deliberately out of order: the story sorts by start time.
        agentSteps: [coder1, planner, reviewer1, coder2, reviewer2, specialist],
      },
    ],
    intent: {
      body: 'Fix the cart total so bundle discounts apply before tax. See https://github.com/acme/shop/issues/12 for the report.\n\nAdd a test.',
      sourceKey: null,
    },
    changesets: [
      {
        id: 'cs-1',
        title: 'fix(cart): apply bundle discounts before tax',
        status: 'dev_deployed',
        prNumber: 7,
        prUrl: 'https://github.com/acme/shop/pull/7',
      },
    ],
    events: [
      {
        type: 'CHANGESET_OPENED',
        occurredAt: new Date(T0).toISOString(),
        payload: { prUrl: 'https://github.com/acme/shop/pull/7', prNumber: 7 },
      },
    ],
  };
}

/** A run whose coder ran out of tool calls; no PR. */
export function failedRun(): StoryInput {
  seq = 0;
  const planner = step('f-plan', 'Planner', 'planner', 0, {
    output: { planMarkdown: '# Plan\n\n- Add a weight field to each product.\n' },
  });
  const coder = step('f-code', 'Coder', 'coder', 2, {
    status: 'failed',
    failureReason: 'tool_call_budget_exhausted',
    totalUsdEstimate: 2,
    toolCalls: Array.from({ length: 5 }, (_, i) => edit(`src/products/p${i}.ts`, 'a', 'b')),
  });
  return {
    run: {
      id: '0f0e0d0c-0000-4000-8000-000000000002',
      status: 'failed',
      startedAt: new Date(T0).toISOString(),
      finishedAt: new Date(T0 + 5 * 60_000).toISOString(),
      metadata: {},
    },
    workflows: [
      {
        id: 'wf-2',
        workflowId: 'multi-agent',
        status: 'failed',
        startedAt: null,
        finishedAt: null,
        agentSteps: [planner, coder],
      },
    ],
    intent: { body: 'Add weights to every product' },
    changesets: [],
    events: [],
  };
}
