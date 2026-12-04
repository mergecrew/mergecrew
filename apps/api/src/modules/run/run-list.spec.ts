import {
  describeFailure,
  firstLine,
  linkedIssue,
  prLabel,
  runAgents,
  runOutcome,
  runGoal,
  runPrs,
  runTitle,
} from './run-list';

const repo = { vcsProvider: 'github', repoFullName: 'acme/widgets' };
const pr = (number: number, status = 'pr_open') => ({
  title: `change ${number}`,
  status,
  prNumber: number,
  prUrl: `https://github.com/acme/widgets/pull/${number}`,
});

describe('firstLine', () => {
  it('takes the first non-empty line without markdown markers or [tags]', () => {
    expect(firstLine('\n\n# Add dark mode\nbody')).toBe('Add dark mode');
    expect(firstLine('[research] [small] Compare roof fans\nmore')).toBe('Compare roof fans');
    expect(firstLine('- item one')).toBe('item one');
    expect(firstLine('   ')).toBeNull();
    expect(firstLine(null)).toBeNull();
  });

  it('cuts long lines at a word boundary', () => {
    const t = firstLine('word '.repeat(60))!;
    expect(t.length).toBeLessThanOrEqual(120);
    expect(t.endsWith('…')).toBe(true);
    expect(t).not.toMatch(/\s…$/);
  });
});

describe('runTitle', () => {
  it('prefers the task, then the plan goal, then the change title', () => {
    expect(runTitle({ intents: [{ body: 'Fix the footer', sourceKey: null }], planGoal: 'g', changesets: [pr(1)] })).toEqual({
      title: 'Fix the footer',
      source: 'task',
    });
    expect(runTitle({ intents: [], planGoal: 'Restore /healthz', changesets: [pr(1)] })).toEqual({
      title: 'Restore /healthz',
      source: 'plan',
    });
    expect(runTitle({ intents: [], planGoal: null, changesets: [pr(1)] })).toEqual({ title: 'change 1', source: 'change' });
    expect(runTitle({ intents: [], planGoal: null, changesets: [] })).toEqual({ title: null, source: null });
  });

  it('puts the task saved on the run first', () => {
    expect(
      runTitle({
        taskTitle: 'Add a CSV export',
        intents: [{ body: 'Fix the footer', sourceKey: null }],
        planGoal: 'g',
        changesets: [pr(1)],
      }),
    ).toEqual({ title: 'Add a CSV export', source: 'task' });
    expect(runTitle({ taskTitle: '  ', intents: [], planGoal: 'g', changesets: [] })).toEqual({
      title: 'g',
      source: 'plan',
    });
  });
});

describe('runGoal', () => {
  it('flattens the goal to one short line', () => {
    expect(runGoal('## Why\n\n- finance asked\n- weekly')).toBe('Why finance asked weekly');
    expect(runGoal(`${'word '.repeat(100)}`)!.length).toBeLessThanOrEqual(240);
    expect(runGoal('  \n ')).toBeNull();
    expect(runGoal(null)).toBeNull();
  });
});

describe('PRs', () => {
  it("uses GitHub's state when known, else the recorded changeset status", () => {
    expect(prLabel('merged', 'dev_deployed')).toBe('merged');
    expect(prLabel(null, 'dev_deployed')).toBe('deployed to dev');
    expect(prLabel(null, 'pr_open')).toBe('open');
    expect(prLabel(null, 'proposed')).toBeNull();
  });

  it('lists each PR once and skips changes without one', () => {
    const prs = runPrs([pr(3), { ...pr(3), title: 'dup' }, { ...pr(4), prUrl: null }, pr(5, 'promoted')], new Map([[3, 'merged']]));
    expect(prs).toEqual([
      { number: 3, url: 'https://github.com/acme/widgets/pull/3', state: 'merged', label: 'merged' },
      { number: 5, url: 'https://github.com/acme/widgets/pull/5', state: null, label: 'shipped' },
    ]);
  });
});

describe('runOutcome', () => {
  const base = { steps: [], changesets: [], prs: [] };

  it('names the PR and its state, and counts the rest', () => {
    const prs = runPrs([pr(31), pr(32)], new Map([[31, 'merged']]));
    expect(runOutcome({ ...base, status: 'done', prs })).toEqual({
      tone: 'positive',
      text: 'Opened PR #31 and 1 more · merged',
    });
  });

  it('explains why a run that is "done" stopped early', () => {
    const steps = [
      { agentKind: 'Planner', status: 'done', failureReason: null, startedAt: '2026-12-01T10:00:00Z' },
      { agentKind: 'Coder', status: 'failed', failureReason: 'tool_call_budget_exhausted', startedAt: '2026-12-01T10:01:00Z' },
      { agentKind: 'Reviewer', status: 'failed', failureReason: 'clone_failed', startedAt: '2026-12-01T10:02:00Z' },
    ];
    expect(runOutcome({ ...base, status: 'done', steps })).toEqual({
      tone: 'warning',
      text: 'Stopped: tool-call limit reached',
    });
  });

  it('covers live, cancelled, no-PR and empty runs', () => {
    expect(runOutcome({ ...base, status: 'running' }).text).toBe('Running now');
    expect(runOutcome({ ...base, status: 'paused_gate' }).text).toBe('Waiting for your approval');
    expect(runOutcome({ ...base, status: 'cancelled' }).text).toBe('Cancelled');
    expect(runOutcome({ ...base, status: 'done', changesets: [{ ...pr(1, 'blocked'), prUrl: null }] }).text).toBe(
      'Blocked: change over the size limit',
    );
    expect(runOutcome({ ...base, status: 'done', changesets: [{ ...pr(1, 'proposed'), prUrl: null }] }).text).toBe(
      'Made changes, no PR opened',
    );
    expect(runOutcome({ ...base, status: 'failed' })).toEqual({ tone: 'negative', text: 'Failed' });
    expect(runOutcome({ ...base, status: 'done' })).toEqual({ tone: 'neutral', text: 'Finished with no changes' });
  });
});

describe('describeFailure', () => {
  it.each([
    ['org daily budget exhausted: spent $10.00 of $5.00', 'Stopped: daily spend budget reached'],
    ['org monthly spend cap exhausted: spent $1 of $1', 'Stopped: monthly spend limit reached'],
    [
      'org_spend_limit_reached: monthly spend limit reached, org spent $100.00 of $100.00 this month',
      'Stopped: monthly spend limit reached',
    ],
    ['org_spend_limit_reached', 'Stopped: monthly spend limit reached'],
    ['run_budget_exhausted', 'Stopped: run budget reached'],
    ['tokens', 'Stopped: token limit reached'],
    ['step_iteration_budget_exhausted', 'Stopped: step limit reached'],
    ['gate on do_not_touch path (operator closed)', 'Stopped: approval declined'],
    ['clone_failed', "Failed: couldn't clone the repo"],
    ['runner_threw: boom', 'Failed: runner error'],
    ['runner_dead: heartbeat stale 300s', 'Failed: runner stopped responding'],
    ['400 {"type":"error","error":{"type":"invalid_request_error"}}', 'Failed: model API error'],
    ['something_odd_happened', 'Failed: something odd happened'],
  ])('%s', (reason, text) => {
    expect(describeFailure(reason).text).toBe(text);
  });
});

describe('runAgents', () => {
  it('lists agents in the order they first ran with their step counts', () => {
    const s = (agentKind: string, m: number) => ({
      agentKind,
      status: 'done',
      failureReason: null,
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, m)),
    });
    expect(runAgents([s('Reviewer', 3), s('Coder', 2), s('Planner', 1), s('Coder', 4)])).toEqual([
      { name: 'Planner', steps: 1 },
      { name: 'Coder', steps: 2 },
      { name: 'Reviewer', steps: 1 },
    ]);
  });
});

describe('linkedIssue', () => {
  const i = (body: string, sourceKey: string | null = null) => [{ body, sourceKey }];

  it('finds the issue from a source key, a repo issue link, or "fixes #n"', () => {
    expect(linkedIssue(i('x', 'github:issue:7'), repo)).toEqual({
      number: 7,
      url: 'https://github.com/acme/widgets/issues/7',
    });
    expect(linkedIssue(i('See https://github.com/acme/widgets/issues/42 for context'), repo)?.number).toBe(42);
    expect(linkedIssue(i('Closes #9'), repo)?.number).toBe(9);
  });

  it('reads issues-as-backlog keys for the connected repo only', () => {
    expect(linkedIssue(i('x', 'github:issue:Acme/Widgets#15'), repo)).toEqual({
      number: 15,
      url: 'https://github.com/acme/widgets/issues/15',
    });
    expect(linkedIssue(i('x', 'github:issue:other/repo#15'), repo)).toBeNull();
  });

  it('ignores other repos, bare numbers and non-GitHub repos', () => {
    expect(linkedIssue(i('See https://github.com/other/repo/issues/42'), repo)).toBeNull();
    expect(linkedIssue(i('Bump to #3 in the list'), repo)).toBeNull();
    expect(linkedIssue(i('Fixes #9'), { vcsProvider: 'gitlab', repoFullName: 'acme/widgets' })).toBeNull();
    expect(linkedIssue(i('Fixes #9'), null)).toBeNull();
  });
});
