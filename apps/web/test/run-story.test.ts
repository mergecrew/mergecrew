import { describe, expect, it } from 'vitest';
import {
  buildRunStory,
  explainFailure,
  lineDelta,
  planKeyPoints,
  summarizeActivity,
  summarizerFor,
  genericSummarizer,
  taskTitle,
  humanDuration,
  usd,
} from '../src/lib/run-story';
import { call, edit, err, failedRun, ok, read, reviewedRun } from './fixtures/run-story';

const texts = (calls: Parameters<typeof summarizeActivity>[0]) =>
  summarizeActivity(calls).map((l) => l.text);

describe('skill summarizers', () => {
  it('folds reads into one line and names the shared folder', () => {
    const lines = summarizeActivity([
      read('docs/guide/a.md'),
      read('docs/guide/b.md'),
      read('docs/guide/a.md'),
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'read',
      text: 'Read 2 files in docs/guide/',
      calls: 3,
      failed: 0,
    });
    expect(lines[0]!.items).toEqual([
      { text: 'docs/guide/a.md', note: '2 reads' },
      { text: 'docs/guide/b.md', note: undefined },
    ]);
  });

  it('names one file directly and the main folders when there is no shared one', () => {
    expect(texts([read('README.md')])).toEqual(['Read README.md']);
    expect(
      texts([read('src/a/x.ts'), read('src/a/y.ts'), read('lib/z.ts'), read('test/q.ts')]),
    ).toEqual(['Read 4 files, mostly in src/a/ and lib/']);
  });

  it('counts edited lines and merges writes into the same line', () => {
    const lines = summarizeActivity([
      edit('src/cart/total.ts', 'a\nb\nc', 'a\nB\nB2\nc'),
      call(
        'repo.write_file',
        { path: 'src/cart/new.ts', content: 'x\ny\n' },
        ok('wrote', { path: 'src/cart/new.ts', bytes: 4 }),
      ),
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toBe('Edited 2 files in src/cart/ (+4 −1)');
    expect(lines[0]!.items.map((i) => `${i.text} ${i.note}`)).toEqual([
      'src/cart/total.ts +2 −1',
      'src/cart/new.ts +2 −0 · wrote the whole file',
    ]);
    expect(texts([edit('src/a.ts', 'x', 'y')])).toEqual(['Edited src/a.ts (+1 −1)']);
  });

  it('reports failed edits with a friendly error', () => {
    const [line] = summarizeActivity([
      call(
        'repo.edit_file',
        { path: 'src/a.ts', old_string: 'q', new_string: 'r' },
        err('repo.edit_file: old_string not found in src/a.ts'),
        { isError: true },
      ),
    ]);
    expect(line).toMatchObject({
      text: 'Tried to change 1 file',
      failed: 1,
      errors: ['old_string not found in src/a.ts'],
    });
  });

  it('gives every commit its own line', () => {
    const lines = summarizeActivity([
      call(
        'repo.git.commit',
        { type: 'feat', scope: 'cart', message: 'add totals' },
        ok('commit', { sha: 'abcdef1234', message: 'feat(cart): add totals' }),
      ),
      call('repo.git.commit', { message: 'second' }, err('git commit failed (exit 1): '), {
        isError: true,
      }),
    ]);
    expect(lines.map((l) => [l.text, l.note])).toEqual([
      ['Committed “feat(cart): add totals”', 'abcdef1'],
      ['Tried to commit “second”', undefined],
    ]);
  });

  it('summarizes code and web searches with their queries', () => {
    expect(
      texts([call('repo.search', { query: 'total' }, ok('2 hits', { matches: [{}, {}] }))]),
    ).toEqual(['Searched the code for “total”']);
    expect(
      texts([
        call('repo.search', { query: 'a' }, ok('', { matches: [] })),
        call('repo.search', { query: 'b' }, ok('', { matches: [] })),
        call('repo.search', { query: 'c' }, ok('', { matches: [] })),
        call('repo.search', { query: 'd' }, ok('', { matches: [] })),
      ]),
    ).toEqual(['Searched the code 4 times (“a”, “b” and 2 more)']);
    expect(
      texts([
        call('web.search', { query: 'bulk order shipping rates' }, ok('', {})),
        call('web.search', { query: 'freight weight limits' }, ok('', {})),
        call('web.search', { query: 'pallet sizes' }, ok('', {})),
      ]),
    ).toEqual(['Searched the web 3 times (“bulk order shipping rates” and 2 more)']);
  });

  it("shows Anthropic's server-side web searches and fetches the agent loop records", () => {
    // Shapes written by agent-runtime's server-tools.ts.
    const search = call(
      'web.search',
      { query: 'example widget release notes' },
      {
        output: {
          query: 'example widget release notes',
          resultCount: 2,
          results: [{ url: 'https://example.com/a', title: 'A' }, { url: 'https://example.org/b', title: 'B' }],
        },
        brief: '2 results',
      },
    );
    const [one] = summarizeActivity([search]);
    expect(one).toMatchObject({ text: 'Searched the web for “example widget release notes”', note: '2 results' });

    const failedSearch = call(
      'web.search',
      { query: 'example widget hooks' },
      { error: 'max_uses_exceeded', brief: 'error: max_uses_exceeded' },
      { isError: true },
    );
    const [two] = summarizeActivity([search, failedSearch]);
    expect(two!.items.map((i) => [i.note, i.failed])).toEqual([
      ['2 results', false],
      ['max uses exceeded', true],
    ]);

    const [fetched] = summarizeActivity([
      call(
        'web.fetch',
        { url: 'https://example.com/widgets/3.0' },
        { output: { url: 'https://example.com/widgets/3.0', title: 'Widget 3.0' }, brief: 'fetched' },
      ),
    ]);
    expect(fetched).toMatchObject({ text: 'Opened example.com/widgets/3.0', href: 'https://example.com/widgets/3.0' });
  });

  it('lists folders and fetched sites', () => {
    expect(
      texts([call('repo.list_paths', { dir: 'src' }, ok('2 paths', { paths: ['a', 'b'] }))]),
    ).toEqual(['Listed the files in src/ (2 paths)']);
    expect(
      texts([
        call('repo.list_paths', { dir: '.' }, ok('', { paths: [] })),
        call('repo.list_paths', { dir: 'docs' }, ok('', { paths: [] })),
      ]),
    ).toEqual(['Looked through 2 folders (the project root and docs/)']);
    const [line] = summarizeActivity([
      call('web.fetch_url', { url: 'https://www.example.com/a' }, ok('200', { status: 200 })),
      call('web.fetch_url', { url: 'https://example.org/b' }, ok('404', { status: 404 })),
      call('web.fetch_url', { url: 'javascript:alert(1)' }, err('bad url'), { isError: true }),
    ]);
    expect(line!.text).toBe('Opened 3 web pages on 2 sites (example.com and example.org)');
    expect(line).toMatchObject({ note: '1 returned an error page', failed: 1 });
    expect(line!.items.map((i) => i.href)).toEqual([
      'https://www.example.com/a',
      'https://example.org/b',
      undefined,
    ]);
  });

  it('summarizes tracker skills', () => {
    expect(
      texts([
        call(
          'tracker.get_issue',
          { id: '12' },
          ok('issue 12', {
            id: '12',
            title: 'Totals are wrong',
            url: 'https://github.com/acme/shop/issues/12',
            comments: [],
          }),
        ),
      ]),
    ).toEqual(['Read issue #12 “Totals are wrong”']);
    expect(
      texts([
        call(
          'tracker.list_issues',
          {},
          ok('2 issues', {
            issues: [
              { id: '1', title: 'A' },
              { id: '2', title: 'B' },
            ],
          }),
        ),
      ]),
    ).toEqual(['Checked the issue tracker (2 issues found)']);
    expect(
      texts([
        call(
          'tracker.create_issue',
          { title: 'Follow-up: rounding' },
          ok('created 13', { id: '13' }),
        ),
      ]),
    ).toEqual(['Opened a new issue “Follow-up: rounding”']);
    expect(
      texts([
        call(
          'tracker.comment_issue',
          { id: '12', body: 'Fixed in PR' },
          ok('commented 12', { ok: true }),
        ),
      ]),
    ).toEqual(['Commented on issue #12']);
  });

  it('falls back to a generic line for unknown skills', () => {
    expect(summarizerFor('deploy.dev')).toBe(genericSummarizer);
    expect(texts([call('deploy.dev', {}, ok('deployed to dev', {}))])).toEqual([
      'Used deploy.dev: deployed to dev',
    ]);
    expect(
      texts([call('memory.store', {}, ok('', {})), call('memory.store', {}, ok('', {}))]),
    ).toEqual(['Used memory.store 2 times']);
  });

  it('keeps groups in the order they first appeared', () => {
    const kinds = summarizeActivity([read('a.ts'), edit('a.ts', 'x', 'y'), read('b.ts')]).map(
      (l) => l.kind,
    );
    expect(kinds).toEqual(['read', 'edit']);
  });
});

describe('helpers', () => {
  it('lineDelta ignores shared leading and trailing lines', () => {
    expect(lineDelta('a\nb\nc', 'a\nc')).toEqual({ added: 0, removed: 1 });
    expect(lineDelta('x', 'x\ny')).toEqual({ added: 1, removed: 0 });
    expect(lineDelta('one', 'two')).toEqual({ added: 1, removed: 1 });
  });

  it('formats durations and money', () => {
    expect(humanDuration(38_000)).toBe('38 s');
    expect(humanDuration(252_000)).toBe('4 min 12 s');
    expect(humanDuration(3_900_000)).toBe('1 h 5 min');
    expect(usd(3.444)).toBe('$3.44');
    expect(usd(0.004)).toBe('<$0.01');
    expect(usd(0)).toBe('$0');
  });

  it('takes a short title from the task text', () => {
    expect(taskTitle('Fix the cart total. Then add a test.')).toBe('Fix the cart total');
    expect(taskTitle('**Refactor** the checkout\n\nmore')).toBe('Refactor the checkout');
    expect(taskTitle('x'.repeat(200)).length).toBeLessThanOrEqual(90);
  });

  it('pulls the summary and top-level points out of a plan', () => {
    const kp = planKeyPoints(
      '# Plan\n\nIntro one. Intro two.\n\n## Steps\n\n- First **thing**. More detail.\n  - nested\n1. Second\n',
    );
    expect(kp).toEqual({
      summary: 'Intro one. Intro two.',
      points: ['First thing.', 'Second'],
      more: 0,
    });
    expect(planKeyPoints('- `f()` clamps to `[min ?? 0, max]`. Then more.').points).toEqual([
      '`f()` clamps to `[min ?? 0, max]`.',
    ]);
  });
});

describe('explainFailure', () => {
  it('explains known reasons with a likely fix', () => {
    expect(explainFailure('tool_call_budget_exhausted')).toMatchObject({
      title: 'Ran out of tool calls before it finished.',
      fix: expect.stringContaining('budget profile'),
    });
    expect(explainFailure('org daily budget exhausted: spent $10.00 of $10.00')?.title).toBe(
      'The organization reached its daily spending cap.',
    );
    expect(
      explainFailure('org_spend_limit_reached: monthly spend limit reached, org spent $100.00 of $100.00 this month'),
    ).toMatchObject({
      title: 'The organization reached its monthly spend limit.',
      fix: expect.stringMatching(/raise or turn off the monthly spend limit/),
    });
    expect(explainFailure('gate on docs/notes.md (operator closed)')?.title).toBe(
      'Stopped for approval (docs/notes.md) and an operator declined it.',
    );
    expect(explainFailure('runner_threw: \nInvalid `prisma.x()` invocation')?.title).toBe(
      'The runner hit an internal error.',
    );
    expect(
      explainFailure('400 {"type":"error","error":{"type":"invalid_request_error"}}')?.title,
    ).toBe('The AI provider rejected a request.');
  });

  it('tells an out-of-credit provider apart from a rate limit', () => {
    const credit = 'The AI provider account is out of credit.';
    expect(
      explainFailure(
        'provider_out_of_credit: openai insufficient_quota (HTTP 429): 429 You exceeded your current quota',
      )?.title,
    ).toBe(credit);
    expect(
      explainFailure(
        '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
      )?.title,
    ).toBe(credit);
    expect(
      explainFailure('rate_limit_retries_exhausted: the provider kept rate-limiting this step')
        ?.title,
    ).toBe('The AI provider kept rate-limiting the request, so the step stopped retrying.');
  });

  it('keeps unknown reasons readable and returns null for none', () => {
    expect(explainFailure('something_odd')).toEqual({
      title: 'Failed: something odd',
      fix: null,
      raw: 'something_odd',
    });
    expect(explainFailure(null)).toBeNull();
  });
});

describe('buildRunStory', () => {
  const now = Date.parse('2026-01-05T11:00:00Z');

  it('shows why a repo mergecrew.yaml was not applied, once', () => {
    const input = reviewedRun();
    const message = 'mergecrew.yaml in the repo was not applied: it has no `lifecycle:` section.';
    const ev = {
      type: 'CONFIG_NOT_APPLIED',
      occurredAt: '2026-01-05T10:00:00Z',
      payload: { path: 'mergecrew.yaml', message, lifecycleVersion: 3 },
    };
    input.events = [...(input.events ?? []), ev, ev];
    expect(buildRunStory(input, now).notices).toEqual([message]);
    expect(buildRunStory(reviewedRun(), now).notices).toEqual([]);
  });

  it('tells a reviewed run in order with results, links and costs', () => {
    const story = buildRunStory(reviewedRun(), now);
    expect(story.title).toBe('Fix the cart total so bundle discounts apply before tax');
    expect(story.statusLabel).toBe('Finished');
    expect(story.durationMs).toBe(12 * 60_000 + 30_000);
    expect(story.prs).toEqual([
      { label: 'PR #7', href: 'https://github.com/acme/shop/pull/7', note: 'dev deployed' },
    ]);
    expect(story.issues).toEqual([
      { label: 'Issue #12', href: 'https://github.com/acme/shop/issues/12' },
    ]);
    expect(story.outcome).toBe('Opened pull request #7 and the reviewer approved it.');

    expect(story.steps.map((s) => [s.label, s.round, s.statusLabel])).toEqual([
      ['Planner', 1, 'Finished'],
      ['Coder', 1, 'Finished'],
      ['Reviewer', 1, 'Finished'],
      ['Coder', 2, 'Finished'],
      ['Reviewer', 2, 'Finished'],
      ['Reviewer · source-checker', 1, 'Skipped'],
    ]);
    expect(story.steps[3]!.goal).toBe('Went back to fix what the reviewer asked for.');
    expect(story.steps[5]).toMatchObject({
      skipped: 'no files under docs/ changed',
      goal: 'Checked the changes as the source checker specialist.',
    });

    const plannerLines = story.steps[0]!.activity.map((l) => l.text);
    expect(plannerLines).toEqual([
      'Listed the files in src/cart/ (3 paths)',
      'Read 3 files in src/cart/',
      'Searched the code 2 times (“applyDiscount” and “(?i)bundle”)',
      'Searched the web for “bundle discount rounding rules”',
    ]);
    const plan = story.steps[0]!.result;
    expect(plan).toMatchObject({
      type: 'plan',
      summary:
        "The cart total ignores discounts on bundles. I'll fix the total and add a test. I couldn't run the tests.",
      points: [
        '`src/cart/total.ts`: apply bundle discounts before tax.',
        '`src/cart/total.test.ts` (new): cover bundles.',
        '`docs/cart.md`: document the rule.',
      ],
    });

    const coderLines = story.steps[1]!.activity.map((l) => [l.text, l.failed]);
    expect(coderLines).toEqual([
      ['Read src/cart/total.ts', 0],
      ['Edited 2 files in src/cart/ (+6 −2)', 1],
      ['Opened 3 web pages on 2 sites (example.com and docs.example.org)', 1],
      ['Committed “fix(cart): apply bundle discounts before tax”', 0],
    ]);
    expect(story.steps[1]!.result).toMatchObject({
      type: 'note',
      summary: 'I fixed the total and added a test.',
    });

    expect(story.steps[2]!.result).toMatchObject({
      type: 'review',
      verdict: 'changes',
      verdictLabel: 'Asked for changes',
      requestedChanges: ['Add a test for an empty cart in `src/cart/total.test.ts`.'],
    });

    expect(story.costs.map((c) => [c.label, c.runs, Math.round(c.usd * 100)])).toEqual([
      ['Coder', 2, 180],
      ['Reviewer', 2, 55],
      ['Planner', 1, 40],
      ['Reviewer · source-checker', 1, 0],
    ]);
    expect(story.usd).toBeCloseTo(2.75);
    expect(story.costs.reduce((a, c) => a + c.share, 0)).toBeCloseTo(1);
  });

  it('explains a failed step in the outcome', () => {
    const story = buildRunStory(failedRun(), now);
    expect(story.statusLabel).toBe('Failed');
    expect(story.outcome).toBe('Stopped: the Coder ran out of tool calls before it finished.');
    expect(story.steps[1]!.failure?.fix).toContain('Split the task');
    expect(story.steps[1]!.activity[0]!.text).toBe('Edited 5 files in src/products/ (+5 −5)');
    expect(story.prs).toEqual([]);
  });

  it('reads an org-level cap as something that happened to the run', () => {
    const input = failedRun();
    input.workflows[0]!.agentSteps[1]!.failureReason = 'org daily budget exhausted: spent $5 of $5';
    expect(buildRunStory(input, now).outcome).toBe(
      'Stopped while the Coder was working: the organization reached its daily spending cap.',
    );
  });

  it('describes a run in progress', () => {
    const input = failedRun();
    input.run.status = 'running';
    input.run.finishedAt = null;
    const coder = input.workflows[0]!.agentSteps[1]!;
    coder.status = 'running';
    coder.failureReason = null;
    coder.finishedAt = null;
    const story = buildRunStory(input, now);
    expect(story.live).toBe(true);
    expect(story.statusLabel).toBe('Running');
    expect(story.outcome).toBe('In progress: the Coder is working on it now.');
    expect(story.steps[1]).toMatchObject({ live: true, statusLabel: 'Working', failure: null });
    expect(story.durationMs).toBe(60 * 60_000);
  });

  it('reports a review loop that ran out of rounds', () => {
    const input = reviewedRun();
    input.changesets = [];
    input.events = [{ type: 'REVIEW_LOOP_EXHAUSTED', occurredAt: '', payload: { coderRounds: 3 } }];
    const story = buildRunStory(input, now);
    expect(story.outcome).toBe(
      'Stopped: the reviewer still wanted changes after 3 rounds of fixes.',
    );
    expect(story).toMatchObject({ statusLabel: 'Stopped early', tone: 'negative' });
  });

  it('tells how a branch update went', () => {
    const input = reviewedRun();
    input.changesets = [];
    const started = {
      type: 'BRANCH_UPDATE_STARTED',
      occurredAt: '',
      payload: { prNumber: 12, prUrl: 'https://github.com/acme/shop/pull/12', baseBranch: 'main' },
    };
    input.events = [
      started,
      { type: 'BRANCH_UPDATE_PUSHED', occurredAt: '', payload: { prNumber: 12 } },
    ];
    const story = buildRunStory(input, now);
    expect(story.outcome).toBe(
      'Merged main into pull request #12 and the reviewer approved the update.',
    );
    expect(story.prs.map((p) => p.label)).toEqual(['PR #12']);

    input.events = [
      started,
      {
        type: 'BRANCH_UPDATE_GAVE_UP',
        occurredAt: '',
        payload: { reason: 'plan_gap', handedBack: true },
      },
    ];
    expect(buildRunStory(input, now).outcome).toBe(
      'Could not update pull request #12 with main: the Coder could not resolve the conflicts without guessing. The owner was asked to update it.',
    );
  });

  it('never links to unsafe PR or issue URLs', () => {
    const input = reviewedRun();
    input.changesets = [
      { id: 'x', title: 't', status: 'open', prNumber: 9, prUrl: 'javascript:alert(1)' },
    ];
    input.events = [];
    input.intent = { body: 'See https://evil.example/acme/shop/issues/1' };
    const story = buildRunStory(input, now);
    expect(story.prs).toEqual([{ label: 'PR #9', href: null, note: 'open' }]);
    expect(story.issues).toEqual([]);
  });

  it('links the GitHub issue a task was queued from', () => {
    const input = failedRun();
    input.intent = { body: 'Add dark mode', issueUrl: 'https://github.com/acme/shop/issues/31' };
    expect(buildRunStory(input, now).issues).toEqual([
      { label: 'Issue #31', href: 'https://github.com/acme/shop/issues/31' },
    ]);
    input.intent = { body: 'Add dark mode', issueUrl: 'javascript:alert(1)' };
    expect(buildRunStory(input, now).issues).toEqual([]);
  });

  it('falls back to a run title when there is no task', () => {
    const input = failedRun();
    input.intent = null;
    expect(buildRunStory(input, now).title).toBe('Run 0f0e0d0c');
  });

  it('uses the task saved on the run when no task was picked up', () => {
    const input = failedRun();
    input.intent = null;
    input.run = { ...input.run, taskTitle: 'Add a CSV export', taskGoal: 'Finance asked for it.' };
    const story = buildRunStory(input, now);
    expect(story.title).toBe('Add a CSV export');
    expect(story.task).toBe('Add a CSV export\n\nFinance asked for it.');
  });

  it('prefers the saved title but shows the full task text the run picked up', () => {
    const input = failedRun();
    input.intent = { body: '[small] Add a CSV export, weekly. More words here.\n\nFinance asked for it.' };
    input.run = { ...input.run, taskTitle: 'Add a CSV export, weekly. More words here.' };
    const story = buildRunStory(input, now);
    expect(story.title).toBe('Add a CSV export, weekly. More words here.');
    expect(story.task).toBe(input.intent.body);
  });
});
