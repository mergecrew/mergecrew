import {
  buildTimeline,
  coderReportOf,
  deriveDisplayStatus,
  deriveSummary,
  firstSentence,
  prBodyText,
  reviewOf,
  taskHeadline,
  type StoryStep,
} from './changeset-story';

describe('firstSentence', () => {
  it('skips the heading and strips markdown', () => {
    expect(firstSentence('# Plan\n\nI read `compose.ts` and **found** a hang. Then more.')).toBe(
      'I read compose.ts and found a hang.',
    );
  });

  it('does not split on dots inside file names', () => {
    expect(firstSentence('I wrote the `geom.ts` guards and committed them (`8c308b7`). I did not run tests.')).toBe(
      'I wrote the geom.ts guards and committed them (8c308b7).',
    );
  });

  it('clips long text at a word boundary', () => {
    const s = firstSentence('word '.repeat(100), 40)!;
    expect(s.length).toBeLessThanOrEqual(40);
    expect(s.endsWith('…')).toBe(true);
  });

  it('returns null for empty input', () => {
    expect(firstSentence(null)).toBeNull();
    expect(firstSentence('# Plan\n\n')).toBeNull();
  });
});

describe('prBodyText', () => {
  it('drops the marker, title heading, separator and footer mergecrew writes', () => {
    const body =
      '<!-- Mergecrew changeset cs-1 -->\n\n## feat: dark mode\n\n---\n\n_Authored by a Mergecrew agent. Review and promote, defer, or rollback in the daily digest._';
    expect(prBodyText(body, 'feat: dark mode')).toBeNull();
  });

  it('keeps text a person added', () => {
    const body = '<!-- Mergecrew changeset cs-1 -->\n\n## feat: x\n\nAdds the toggle.\n\n---\n\n_Authored by a Mergecrew agent._';
    expect(prBodyText(body, 'feat: x')).toContain('Adds the toggle.');
  });
});

describe('deriveSummary / taskHeadline', () => {
  it('prefers the Coder report, then PR body, plan and task', () => {
    expect(deriveSummary({ coderReport: 'Did A. Then B.', plan: 'Plan P.' })).toBe('Did A.');
    expect(deriveSummary({ prBody: 'Body. More.', plan: 'Plan P.' })).toBe('Body.');
    expect(deriveSummary({ plan: '# Plan\n\nPlan P.' })).toBe('Plan P.');
    expect(deriveSummary({ task: 'Do the thing' })).toBe('Do the thing');
    expect(deriveSummary({})).toBeNull();
  });

  it('task headline is the first line', () => {
    expect(taskHeadline('Add a toggle\n\nDetails')).toBe('Add a toggle');
    expect(taskHeadline(null)).toBeNull();
  });
});

describe('step outputs', () => {
  it('reads the Coder report as a string or object', () => {
    expect(coderReportOf({ output: ' hi ' })).toBe('hi');
    expect(coderReportOf({ output: { summary: 'x' } })).toBe('x');
    expect(coderReportOf({ output: null })).toBeNull();
  });

  it('reads reviewer verdicts defensively', () => {
    expect(reviewOf({ output: { verdict: 'approve', reasoning: 'ok', requestedChanges: [] } })).toEqual({
      verdict: 'approve',
      reasoning: 'ok',
      requestedChanges: [],
    });
    expect(reviewOf({ output: { verdict: 'weird', requestedChanges: ['a', 3, ''] } })).toEqual({
      verdict: null,
      reasoning: null,
      requestedChanges: ['a'],
    });
  });
});

describe('deriveDisplayStatus', () => {
  const base = { status: 'pr_open', prNumber: 7 };
  it.each([
    [{ ...base, pr: { state: 'merged' as const, isDraft: false } }, 'merged'],
    [{ ...base, status: 'promoted', pr: { state: 'merged' as const, isDraft: false } }, 'shipped'],
    [{ ...base, pr: { state: 'closed' as const, isDraft: false } }, 'closed'],
    [{ ...base, ci: 'failing' as const, reviewVerdict: 'approve' as const }, 'ci_failing'],
    [{ ...base, reviewVerdict: 'request_changes' as const }, 'changes_requested'],
    [{ ...base, reviewVerdict: 'approve' as const }, 'open'],
    [{ ...base, reviewVerdict: 'approve' as const, pr: { state: 'open' as const, isDraft: true } }, 'in_review'],
    [{ ...base }, 'in_review'],
    [{ status: 'dev_deployed', prNumber: 7 }, 'in_review'],
    [{ status: 'dev_deployed' }, 'in_review'],
    [{ status: 'rolled_back', prNumber: 7 }, 'rolled_back'],
    [{ ...base, droppedAt: new Date() }, 'dropped'],
    [{ status: 'blocked' }, 'blocked'],
    [{ status: 'proposed', isDryRun: true }, 'dry_run'],
    [{ status: 'tests_failed' }, 'tests_failed'],
    [{ status: 'deferred' }, 'deferred'],
    [{ status: 'building' }, 'in_progress'],
  ])('%j → %s', (input, expected) => {
    expect(deriveDisplayStatus(input)).toBe(expected);
  });
});

describe('buildTimeline', () => {
  const step = (over: Partial<StoryStep>): StoryStep => ({
    id: Math.random().toString(36),
    agentKind: 'Coder',
    graphNodeKey: 'coder',
    status: 'done',
    startedAt: null,
    finishedAt: null,
    totalUsdEstimate: 0,
    output: null,
    ...over,
  });

  it('orders plan → code → review rounds → PR → CI → merge with per-agent cost', () => {
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 10, m)).toISOString();
    const timeline = buildTimeline({
      steps: [
        step({ graphNodeKey: 'planner', agentKind: 'Planner', startedAt: t(0), finishedAt: t(1), totalUsdEstimate: '1', output: { planMarkdown: '# Plan\n\nDo X.' } }),
        step({ startedAt: t(1), finishedAt: t(3), totalUsdEstimate: '0.5', output: 'Did X.' }),
        step({ graphNodeKey: 'reviewer', agentKind: 'Reviewer', startedAt: t(4), finishedAt: t(5), output: { verdict: 'request_changes', reasoning: 'Needs a test.', requestedChanges: ['Add a test'] } }),
        step({ startedAt: t(5), finishedAt: t(6), output: 'Added the test.' }),
        step({ graphNodeKey: 'reviewer', agentKind: 'Reviewer', startedAt: t(6), finishedAt: t(7), output: { verdict: 'approve', reasoning: 'Good.' } }),
        step({ startedAt: t(8), finishedAt: null, status: 'running' }),
      ],
      events: [
        { type: 'CHANGESET_OPENED', occurredAt: t(3), payload: { sha: 'abc1234def', title: 'feat: x' } },
        { type: 'CHANGESET_OPENED', occurredAt: t(3.5), payload: { prNumber: 9, prUrl: 'https://github.com/a/b/pull/9' } },
        { type: 'CHANGESET_REVIEW_POSTED', occurredAt: t(7), payload: { verdict: 'approve', flippedToReady: true } },
        { type: 'AGENT_TOOL_CALL', occurredAt: t(2), payload: {} },
      ],
      pr: {
        state: 'merged',
        mergedAt: t(30),
        closedAt: t(30),
        url: 'https://github.com/a/b/pull/9',
        commits: [],
        ci: {
          state: 'passing',
          checks: [{ name: 'test', workflowName: 'ci', status: 'completed', conclusion: 'success', url: null, startedAt: t(8), completedAt: t(10) }],
        },
      },
    });
    expect(timeline.map((e) => e.kind)).toEqual([
      'planned',
      'coded',
      'commit',
      'pr_opened',
      'reviewed',
      'coded',
      'reviewed',
      'ready_for_review',
      'ci',
      'merged',
    ]);
    expect(timeline[0]).toMatchObject({ agent: 'Planner', costUsd: 1, detail: 'Do X.' });
    expect(timeline[4]).toMatchObject({ round: 1, verdict: 'request_changes', requestedChanges: ['Add a test'], title: 'Reviewer asked for changes' });
    expect(timeline[5]).toMatchObject({ round: 2, title: 'Coder reworked the change (round 2)' });
    expect(timeline[8]).toMatchObject({ title: 'CI passed' });
  });

  it('prefers PR commits over the commit event and explains an exhausted review loop', () => {
    const timeline = buildTimeline({
      steps: [step({ status: 'failed', failureReason: 'out of budget', startedAt: '2026-01-01T10:00:00Z' })],
      events: [
        { type: 'CHANGESET_OPENED', occurredAt: '2026-01-01T10:01:00Z', payload: { sha: 'abc1234' } },
        { type: 'REVIEW_LOOP_EXHAUSTED', occurredAt: '2026-01-01T10:09:00Z', payload: { cap: 3, coderRounds: 3 } },
      ],
      pr: {
        state: 'open',
        mergedAt: null,
        closedAt: null,
        url: 'u',
        commits: [{ sha: 'abc1234ffff', headline: 'feat: x', body: '', committedAt: '2026-01-01T10:01:00Z', url: null }],
        ci: { state: 'failing', checks: [{ name: 'check', workflowName: 'ci', status: 'completed', conclusion: 'failure', url: null, startedAt: null, completedAt: '2026-01-01T10:05:00Z' }] },
      },
    });
    expect(timeline.map((e) => e.kind)).toEqual(['step_failed', 'commit', 'ci', 'loop_exhausted']);
    expect(timeline[0]).toMatchObject({ detail: 'out of budget' });
    expect(timeline[2]).toMatchObject({ title: 'CI failed', detail: 'Failing: ci / check' });
    expect(timeline[3]!.title).toBe('Review loop stopped after 3 rounds');
  });

  it('shows branch updates: started, pushed, and a hand-back', () => {
    const timeline = buildTimeline({
      steps: [],
      events: [
        {
          type: 'BRANCH_UPDATE_STARTED',
          occurredAt: '2026-01-02T10:00:00Z',
          payload: { prNumber: 12, baseBranch: 'main' },
        },
        {
          type: 'BRANCH_UPDATE_PUSHED',
          occurredAt: '2026-01-02T10:05:00Z',
          payload: { conflicted: ['pins.txt'] },
        },
        {
          type: 'BRANCH_UPDATE_GAVE_UP',
          occurredAt: '2026-01-02T11:00:00Z',
          payload: { reason: 'plan_gap', handedBack: true },
        },
      ],
      pr: null,
    });
    expect(timeline.map((e) => [e.kind, e.title])).toEqual([
      ['branch_update', 'Updating the branch with main'],
      ['branch_update', 'Branch updated'],
      ['loop_exhausted', 'Branch update stopped'],
    ]);
    expect(timeline[1]!.detail).toContain('Resolved conflicts in 1 file');
    expect(timeline[2]!.detail).toContain('asked the owner');
  });

  it('says why a branch update started when CI failed after the base moved', () => {
    const timeline = buildTimeline({
      steps: [],
      events: [
        {
          type: 'BRANCH_UPDATE_STARTED',
          occurredAt: '2026-01-02T10:00:00Z',
          payload: { prNumber: 12, baseBranch: 'main', why: 'behind_failing' },
        },
      ],
      pr: null,
    });
    expect(timeline[0]!.detail).toContain('checks failed on the combined code');
  });

  it('says when mergecrew merged the pull request itself', () => {
    const pr = {
      state: 'merged' as const,
      mergedAt: '2026-01-01T10:30:00Z',
      closedAt: null,
      url: 'u',
      commits: [],
      ci: null,
    };
    const merged = (events: Parameters<typeof buildTimeline>[0]['events']) =>
      buildTimeline({ steps: [], events, pr }).find((e) => e.kind === 'merged')?.title;
    expect(merged([])).toBe('Merged');
    expect(
      merged([
        {
          type: 'CHANGESET_MERGED',
          occurredAt: '2026-01-01T10:30:00Z',
          payload: { prNumber: 9, sha: 'abc' },
        },
      ]),
    ).toBe('Merged by mergecrew');
  });

  it('is empty for a changeset with nothing recorded', () => {
    expect(buildTimeline({ steps: [], events: [] })).toEqual([]);
  });
});
