import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_MERGECREW_YAML } from '../src/default-mergecrew-yaml.js';
import {
  backlogFileEdits,
  findSimilarIssue,
  issueTitleSimilarity,
  CANCEL_REASON_ISSUE_CLAIMED,
  CANCEL_REASON_ISSUE_CLOSED,
  CANCEL_REASON_ISSUE_NOT_APPROVED,
  CANCEL_REASON_ISSUE_WAITING,
  CANCEL_REASON_USER,
  DEFAULT_MAX_ISSUES_PER_RUN,
  DEFAULT_IN_PROGRESS_LABEL,
  DEFAULT_NEEDS_OWNER_LABEL,
  DEFAULT_PROPOSED_LABEL,
  issueBudgetProfile,
  issueClaimedElsewhere,
  issueDependencies,
  issueIntakeSettings,
  issueQueueRank,
  issueQueueVerdict,
  issuesClosedByRun,
  issueSourceKey,
  issueTaskBody,
  parseIssueSourceKey,
  planIssueTask,
  priorityOrderOrDefault,
  withClosingKeywords,
  type ExistingIssueTask,
  type IssueLike,
} from '../src/github-issue-intake.js';
import {
  DEFAULT_APPROVAL_LABEL,
  GitHubTrustGate,
  type GitHubIssueEvent,
  type GitHubTrustApi,
} from '../src/github-trust.js';
import { TASK_DESCRIPTION_MAX } from '../src/task-intent.js';
import { parseIntentBudgetTag } from '../src/budget-profiles.js';

const MAINTAINER = { login: 'octo-maintainer', type: 'User' };
const WRITER = { login: 'octo-writer', type: 'User' };
const STRANGER = { login: 'octo-stranger', type: 'User' };
const APP = { login: 'mergecrew[bot]', type: 'Bot' };

const ROLES: Record<string, string> = { 'octo-maintainer': 'maintain', 'octo-writer': 'write' };

function gate(
  opts: { events?: GitHubIssueEvent[]; failPermission?: boolean; failEvents?: boolean } = {},
) {
  const calls = { permission: 0, events: 0 };
  const api: GitHubTrustApi = {
    async getPermission(login) {
      calls.permission++;
      if (opts.failPermission) throw new Error('HTTP 502');
      return ROLES[login] ?? 'read';
    },
    async listIssueEvents() {
      calls.events++;
      if (opts.failEvents) throw new Error('HTTP 500');
      return opts.events ?? [];
    },
  };
  return { gate: new GitHubTrustGate(api, { appBotLogin: 'mergecrew[bot]' }), calls };
}

const labeledBy = (actor: { login: string; type: string }): GitHubIssueEvent => ({
  event: 'labeled',
  label: { name: DEFAULT_APPROVAL_LABEL },
  actor,
});

const issue = (over: Partial<IssueLike> = {}): IssueLike => ({
  number: 7,
  state: 'open',
  user: MAINTAINER,
  author_association: 'MEMBER',
  labels: [],
  ...over,
});

const ON = { autoQueueMaintainerIssues: true };
const OFF = { autoQueueMaintainerIssues: false };

describe('issueQueueVerdict (trust decisions)', () => {
  it('maintainer-opened issue: queued only when auto-queue is on', async () => {
    expect(await issueQueueVerdict(gate().gate, issue(), ON)).toEqual({
      queue: true,
      via: 'maintainer_opened',
    });
    expect(await issueQueueVerdict(gate().gate, issue({ user: WRITER }), ON)).toEqual({
      queue: true,
      via: 'maintainer_opened',
    });
    expect(await issueQueueVerdict(gate().gate, issue(), OFF)).toEqual({
      queue: false,
      reason: 'auto_queue_off',
    });
  });

  it('auto-queue off: an unlabeled issue costs no API call', async () => {
    const g = gate();
    await issueQueueVerdict(g.gate, issue(), OFF);
    expect(g.calls).toEqual({ permission: 0, events: 0 });
  });

  it('App-opened issue is never queued on its own, even with auto-queue on', async () => {
    expect(await issueQueueVerdict(gate().gate, issue({ user: APP }), ON)).toEqual({
      queue: false,
      reason: 'app_proposed',
    });
  });

  it('the App adding the approval label does not count', async () => {
    const g = gate({ events: [labeledBy(APP)] });
    const v = await issueQueueVerdict(
      g.gate,
      issue({ user: APP, labels: [DEFAULT_APPROVAL_LABEL] }),
      ON,
    );
    expect(v).toEqual({ queue: false, reason: 'app_proposed' });
  });

  describe('queueBacklogIssues (backlog mode feeding its own queue)', () => {
    const appIssue = issue({ user: APP, labels: [DEFAULT_APPROVAL_LABEL, 'mergecrew:proposed'] });
    const BACKLOG_ON = { ...OFF, queueBacklogIssues: true };

    it("on, App-opened and App-labelled, filed by this project's backlog run: queued", async () => {
      const g = gate({ events: [labeledBy(APP)] });
      const v = await issueQueueVerdict(g.gate, appIssue, BACKLOG_ON, {
        filedByBacklogRun: async () => true,
      });
      expect(v).toEqual({ queue: true, via: 'backlog_run' });
    });

    it('off (the default): the App label still does not count, and nothing is looked up', async () => {
      let asked = 0;
      const v = await issueQueueVerdict(gate({ events: [labeledBy(APP)] }).gate, appIssue, OFF, {
        filedByBacklogRun: async () => {
          asked++;
          return true;
        },
      });
      expect(v).toEqual({ queue: false, reason: 'app_proposed' });
      expect(asked).toBe(0);
    });

    it('on, but no backlog run of this project filed it: not queued', async () => {
      for (const filedByBacklogRun of [async () => false, undefined]) {
        const v = await issueQueueVerdict(
          gate({ events: [labeledBy(APP)] }).gate,
          appIssue,
          BACKLOG_ON,
          { filedByBacklogRun },
        );
        expect(v).toEqual({ queue: false, reason: 'app_proposed' });
      }
    });

    it('on: an issue someone else opened, labelled by the App, is not queued', async () => {
      const v = await issueQueueVerdict(
        gate({ events: [labeledBy(APP)] }).gate,
        issue({ user: STRANGER, author_association: 'NONE', labels: [DEFAULT_APPROVAL_LABEL] }),
        BACKLOG_ON,
        { filedByBacklogRun: async () => true },
      );
      expect(v).toEqual({ queue: false, reason: 'auto_queue_off' });
    });

    it('on: still waits for open dependencies', async () => {
      const v = await issueQueueVerdict(
        gate({ events: [labeledBy(APP)] }).gate,
        appIssue,
        BACKLOG_ON,
        { filedByBacklogRun: async () => true, openDependencies: async () => [3] },
      );
      expect(v).toEqual({ queue: false, reason: 'waiting', openDependencies: [3] });
    });
  });

  it('labeled by a maintainer: queued (always, toggle off too), including App-opened issues', async () => {
    const events = [labeledBy(MAINTAINER)];
    for (const user of [STRANGER, APP, MAINTAINER]) {
      const v = await issueQueueVerdict(
        gate({ events }).gate,
        issue({ user, labels: [DEFAULT_APPROVAL_LABEL] }),
        OFF,
      );
      expect(v).toEqual({ queue: true, via: 'approval_label' });
    }
  });

  it('a webhook sender stands in for the events lookup', async () => {
    const g = gate();
    const v = await issueQueueVerdict(
      g.gate,
      issue({ user: STRANGER, labels: [DEFAULT_APPROVAL_LABEL] }),
      OFF,
      {
        labeledBy: MAINTAINER,
      },
    );
    expect(v).toEqual({ queue: true, via: 'approval_label' });
    expect(g.calls.events).toBe(0);
  });

  it('labeled by a non-maintainer: not queued', async () => {
    const v = await issueQueueVerdict(
      gate({ events: [labeledBy(STRANGER)] }).gate,
      issue({ user: STRANGER, author_association: 'NONE', labels: [DEFAULT_APPROVAL_LABEL] }),
      ON,
    );
    expect(v).toEqual({ queue: false, reason: 'not_approved' });
  });

  it('unlabeled issue from an outsider: not queued', async () => {
    const v = await issueQueueVerdict(
      gate().gate,
      issue({ user: STRANGER, author_association: 'NONE' }),
      ON,
    );
    expect(v).toEqual({ queue: false, reason: 'not_approved' });
  });

  it('closed issue: not queued, whatever its labels', async () => {
    const v = await issueQueueVerdict(
      gate({ events: [labeledBy(MAINTAINER)] }).gate,
      issue({ state: 'closed', labels: [DEFAULT_APPROVAL_LABEL] }),
      ON,
    );
    expect(v).toEqual({ queue: false, reason: 'closed' });
  });

  it('an issue someone took is never queued, and costs no API call', async () => {
    const g = gate({ events: [labeledBy(MAINTAINER)] });
    const approved = { labels: [DEFAULT_APPROVAL_LABEL] };
    expect(
      await issueQueueVerdict(g.gate, issue({ ...approved, assignees: [WRITER] }), ON),
    ).toEqual({
      queue: false,
      reason: 'claimed',
    });
    expect(await issueQueueVerdict(g.gate, issue({ ...approved, assignee: STRANGER }), ON)).toEqual(
      {
        queue: false,
        reason: 'claimed',
      },
    );
    expect(
      await issueQueueVerdict(
        g.gate,
        issue({ labels: [DEFAULT_APPROVAL_LABEL, { name: 'MergeCrew:In-Progress' }] }),
        ON,
      ),
    ).toEqual({ queue: false, reason: 'claimed' });
    expect(g.calls).toEqual({ permission: 0, events: 0 });
  });

  it('the in-progress label this project holds, or a custom one it does not use, is no claim', async () => {
    const labels = [DEFAULT_APPROVAL_LABEL, DEFAULT_IN_PROGRESS_LABEL];
    const g = gate({ events: [labeledBy(MAINTAINER)] }).gate;
    expect(await issueQueueVerdict(g, issue({ labels }), ON, { heldHere: true })).toEqual({
      queue: true,
      via: 'approval_label',
    });
    expect(
      await issueQueueVerdict(g, issue({ labels }), { ...ON, inProgressLabel: 'ai:busy' }),
    ).toMatchObject({
      queue: true,
    });
    // An assignee counts even when this project holds the label.
    expect(
      issueClaimedElsewhere({ labels, assignees: [MAINTAINER] }, DEFAULT_IN_PROGRESS_LABEL, true),
    ).toBe(true);
    expect(issueClaimedElsewhere({ labels: [], assignees: [] }, DEFAULT_IN_PROGRESS_LABEL)).toBe(
      false,
    );
  });

  it('pull requests are not issues', async () => {
    expect(await issueQueueVerdict(gate().gate, issue({ pull_request: {} }), ON)).toEqual({
      queue: false,
      reason: 'pull_request',
    });
  });

  it('fails closed on API errors', async () => {
    expect(await issueQueueVerdict(gate({ failPermission: true }).gate, issue(), ON)).toEqual({
      queue: false,
      reason: 'not_approved',
    });
    const v = await issueQueueVerdict(
      gate({ failEvents: true }).gate,
      issue({ user: STRANGER, author_association: 'NONE', labels: [DEFAULT_APPROVAL_LABEL] }),
      OFF,
    );
    expect(v.queue).toBe(false);
  });
});

const row = (over: Partial<ExistingIssueTask>): ExistingIssueTask => ({
  id: 'task-1',
  status: 'queued',
  body: 'Body',
  cancelReason: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});
const QUEUE = { queue: true, via: 'approval_label' } as const;

describe('planIssueTask', () => {
  it('creates a task for a qualifying issue with none', () => {
    expect(planIssueTask({ verdict: QUEUE, existing: [], body: 'B', trigger: 'passive' })).toEqual({
      kind: 'create',
    });
  });

  it('is idempotent: same body → none; edited issue → update the queued body', () => {
    expect(
      planIssueTask({
        verdict: QUEUE,
        existing: [row({ body: 'B' })],
        body: 'B',
        trigger: 'explicit',
      }),
    ).toEqual({
      kind: 'none',
      reason: 'up_to_date',
    });
    expect(
      planIssueTask({
        verdict: QUEUE,
        existing: [row({ body: 'old' })],
        body: 'new',
        trigger: 'passive',
      }),
    ).toEqual({
      kind: 'update_body',
      id: 'task-1',
    });
  });

  it('cancels a still-queued task when the issue closes or loses its approval', () => {
    expect(
      planIssueTask({
        verdict: { queue: false, reason: 'closed' },
        existing: [row({})],
        body: 'B',
        trigger: 'passive',
      }),
    ).toEqual({ kind: 'cancel', ids: ['task-1'], reason: CANCEL_REASON_ISSUE_CLOSED });
    expect(
      planIssueTask({
        verdict: { queue: false, reason: 'not_approved' },
        existing: [row({})],
        body: 'B',
        trigger: 'passive',
      }),
    ).toEqual({ kind: 'cancel', ids: ['task-1'], reason: CANCEL_REASON_ISSUE_NOT_APPROVED });
  });

  it('cancels a still-queued task when someone else takes the issue, and requeues once they let go', () => {
    expect(
      planIssueTask({
        verdict: { queue: false, reason: 'claimed' },
        existing: [row({})],
        body: 'B',
        trigger: 'passive',
      }),
    ).toEqual({ kind: 'cancel', ids: ['task-1'], reason: CANCEL_REASON_ISSUE_CLAIMED });
    const cancelled = row({ status: 'cancelled', cancelReason: CANCEL_REASON_ISSUE_CLAIMED });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [cancelled], body: 'B', trigger: 'passive' }),
    ).toEqual({
      kind: 'create',
    });
  });

  it('never touches a task a run already took', () => {
    const picked = row({ status: 'picked_up' });
    expect(
      planIssueTask({
        verdict: { queue: false, reason: 'closed' },
        existing: [picked],
        body: 'B',
        trigger: 'passive',
      }),
    ).toEqual({ kind: 'none', reason: 'not_queued' });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [picked], body: 'B', trigger: 'passive' }),
    ).toEqual({
      kind: 'none',
      reason: 'already_handled',
    });
  });

  it('requeues after a sync cancel (reopened / relabeled)', () => {
    const cancelled = row({ status: 'cancelled', cancelReason: CANCEL_REASON_ISSUE_CLOSED });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [cancelled], body: 'B', trigger: 'passive' }),
    ).toEqual({
      kind: 'create',
    });
  });

  it('a task a person cancelled comes back only on an explicit relabel', () => {
    const cancelled = row({ status: 'cancelled', cancelReason: CANCEL_REASON_USER });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [cancelled], body: 'B', trigger: 'passive' }),
    ).toEqual({
      kind: 'none',
      reason: 'already_handled',
    });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [cancelled], body: 'B', trigger: 'explicit' }),
    ).toEqual({
      kind: 'create',
    });
  });

  it('an explicit relabel after a finished run queues again, but not while the run is going', () => {
    const done = row({ status: 'picked_up', runActive: false });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [done], body: 'B', trigger: 'explicit' }),
    ).toEqual({ kind: 'create' });
    const running = row({ status: 'picked_up', runActive: true });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [running], body: 'B', trigger: 'explicit' }),
    ).toEqual({
      kind: 'none',
      reason: 'run_active',
    });
  });

  it('judges by the newest row', () => {
    const older = row({
      id: 'a',
      status: 'cancelled',
      cancelReason: CANCEL_REASON_ISSUE_CLOSED,
      createdAt: new Date(1),
    });
    const newer = row({ id: 'b', status: 'picked_up', createdAt: new Date(2) });
    expect(
      planIssueTask({ verdict: QUEUE, existing: [older, newer], body: 'B', trigger: 'passive' }),
    ).toEqual({
      kind: 'none',
      reason: 'already_handled',
    });
  });
});

describe('settings, source keys and bodies', () => {
  it('fills defaults', () => {
    expect(issueIntakeSettings(null)).toEqual({
      approvalLabel: DEFAULT_APPROVAL_LABEL,
      proposedLabel: DEFAULT_PROPOSED_LABEL,
      inProgressLabel: DEFAULT_IN_PROGRESS_LABEL,
      needsOwnerLabel: DEFAULT_NEEDS_OWNER_LABEL,
      autoQueueMaintainerIssues: false,
      maxIssuesPerRun: DEFAULT_MAX_ISSUES_PER_RUN,
      priorityOrder: [],
      queueBacklogIssues: false,
    });
    expect(DEFAULT_IN_PROGRESS_LABEL).toBe('mergecrew:in-progress');
    expect(DEFAULT_NEEDS_OWNER_LABEL).toBe('mergecrew:needs-owner');
    expect(
      issueIntakeSettings({
        approvalLabel: ' go ',
        proposedLabel: 'idea',
        inProgressLabel: ' busy ',
        needsOwnerLabel: ' ask ',
        autoQueueMaintainerIssues: true,
        maxIssuesPerRun: 2,
        queueBacklogIssues: true,
      }),
    ).toEqual({
      approvalLabel: 'go',
      proposedLabel: 'idea',
      inProgressLabel: 'busy',
      needsOwnerLabel: 'ask',
      autoQueueMaintainerIssues: true,
      maxIssuesPerRun: 2,
      priorityOrder: [],
      queueBacklogIssues: true,
    });
    expect(
      issueIntakeSettings({
        autoQueueMaintainerIssues: 'yes',
        maxIssuesPerRun: -1,
        queueBacklogIssues: 'true',
      }),
    ).toMatchObject({
      autoQueueMaintainerIssues: false,
      queueBacklogIssues: false,
      maxIssuesPerRun: DEFAULT_MAX_ISSUES_PER_RUN,
    });
    expect(issueIntakeSettings({ maxIssuesPerRun: 0 }).maxIssuesPerRun).toBe(0);
  });

  it('round-trips source keys, case-insensitive on the repo', () => {
    const key = issueSourceKey('Acme/Web-App', 12);
    expect(key).toBe('github:issue:acme/web-app#12');
    expect(parseIssueSourceKey(key)).toEqual({ repoFullName: 'acme/web-app', number: 12 });
    expect(parseIssueSourceKey('sentry:issue:12')).toBeNull();
    expect(parseIssueSourceKey('github:issue:acme/web#0')).toBeNull();
  });

  it('builds the task body from title + body, dropping template comments', () => {
    const body = issueTaskBody({
      number: 3,
      title: '  Add   dark mode ',
      body: '<!-- template hint -->\r\nUsers want it.',
      html_url: 'https://github.com/acme/web/issues/3',
    });
    expect(body).toBe(
      'Add dark mode\n\nUsers want it.\n\nFrom GitHub issue #3: https://github.com/acme/web/issues/3',
    );
    expect(issueTaskBody({ number: 4, title: 'Only a title' })).toBe(
      'Only a title\n\nFrom GitHub issue #4',
    );
  });

  it('caps a long issue body', () => {
    const body = issueTaskBody({
      number: 5,
      title: 'Long',
      body: 'x'.repeat(TASK_DESCRIPTION_MAX * 2),
    });
    expect(body.length).toBeLessThanOrEqual(TASK_DESCRIPTION_MAX + 10);
    expect(body.endsWith('From GitHub issue #5')).toBe(true);
  });
});

describe('issue title similarity', () => {
  it('treats near-identical titles as duplicates', () => {
    expect(
      issueTitleSimilarity('Add retry to export job', 'add retry to the export job!'),
    ).toBeGreaterThanOrEqual(0.8);
    expect(issueTitleSimilarity('Add retry to export job', 'Dark mode for settings')).toBe(0);
    expect(issueTitleSimilarity('#', '#')).toBe(1);
  });

  it('finds the closest open issue above the threshold', () => {
    const open = [
      { id: '1', title: 'Export job retries on timeout' },
      { id: '2', title: 'Add retry to export job' },
    ];
    expect(findSimilarIssue('add retry to export job', open)?.id).toBe('2');
    expect(findSimilarIssue('Something else entirely', open)).toBeNull();
  });

  it('counts a title with a few words added as the same issue', () => {
    const open = [
      { id: '7', title: 'PF-07: shell is 236.5 KB gzip, 1.5 KB over the 235 KB target' },
    ];
    expect(
      findSimilarIssue(
        'PF-07: shell is 236.5 KB gzip, 1.5 KB over the 235 KB target; budgets need owner',
        open,
      )?.id,
    ).toBe('7');
    // Short titles need real overlap, not containment.
    expect(
      findSimilarIssue('Fix tests', [{ id: '8', title: 'Fix tests in the export job' }]),
    ).toBeNull();
  });
});

describe('default lifecycle: follow-ups as issues', () => {
  it('binds tracker.create_issue to the writing agents and tells them not to keep backlog files', () => {
    const cfg = parseYaml(DEFAULT_MERGECREW_YAML) as {
      agents: Record<string, { systemPrompt?: string; skills?: string[] }>;
    };
    for (const ref of ['backend_engineer', 'frontend_engineer', 'doc_writer']) {
      const a = cfg.agents[ref]!;
      expect(a.skills).toContain('tracker.create_issue');
      expect(a.systemPrompt).toMatch(/file it with tracker\.create_issue/);
      expect(a.systemPrompt).toMatch(
        /Never record\s+follow-ups, TODO lists or backlogs in repo files/,
      );
      expect(a.systemPrompt).toMatch(
        /no secrets,\s+credentials, infrastructure details or internal URLs/,
      );
    }
  });
});

describe('backlogFileEdits', () => {
  it('flags backlog / TODO / roadmap docs, not source files', () => {
    expect(
      backlogFileEdits([
        'BACKLOG.md',
        'docs/TODO.md',
        'docs/roadmap-2027.md',
        'TODO',
        'notes/follow-ups.txt',
        'src/todo.ts',
        'apps/web/roadmap.tsx',
        'docs/specs/export.md',
        'README.md',
      ]),
    ).toEqual([
      'BACKLOG.md',
      'docs/TODO.md',
      'docs/roadmap-2027.md',
      'TODO',
      'notes/follow-ups.txt',
    ]);
  });
});

describe('closing issues from a PR', () => {
  it('keeps only issues on the PR repo, unique and sorted', () => {
    expect(
      issuesClosedByRun(
        [
          'github:issue:acme/web#9',
          'github:issue:ACME/web#2',
          'github:issue:other/web#4',
          'sentry:issue:1',
          null,
          'github:issue:acme/web#9',
        ],
        'Acme/Web',
      ),
    ).toEqual([2, 9]);
  });

  it('adds `Closes #n` only for issues the body does not already close', () => {
    expect(withClosingKeywords('Body', [1, 2])).toBe('Body\n\nCloses #1\nCloses #2');
    expect(withClosingKeywords('Resolves #1', [1])).toBe('Resolves #1');
    expect(withClosingKeywords('see #12', [1])).toBe('see #12\n\nCloses #1');
    expect(withClosingKeywords('', [3])).toBe('Closes #3');
    expect(withClosingKeywords('Body', [])).toBe('Body');
  });
});

describe('issue dependencies', () => {
  const REPO = 'acme/widgets';

  it('reads #n references and same-repo URLs on "Depends on" lines only', () => {
    const body = [
      'Some context mentioning #3.',
      '**Depends on:** #12, #4 and https://github.com/Acme/Widgets/issues/30',
      'depends on #12 again',
      'See also #99.',
    ].join('\n');
    expect(issueDependencies(body, REPO, 7)).toEqual([4, 12, 30]);
  });

  it('reads only the sentence after "Depends on", not the rest of its line', () => {
    expect(
      issueDependencies(
        'Part of the plan (epic #155). Depends on: nothing. Who: mergecrew.',
        REPO,
        249,
      ),
    ).toEqual([]);
    expect(
      issueDependencies(
        'Epic #332. Depends on: #333 (HT-01); #129 (MW-03, closed). Who: #9.',
        REPO,
      ),
    ).toEqual([129, 333]);
    expect(
      issueDependencies(
        'Depends on: #216 (CB-04), #186 (FS-06), all closed. See #400. Depends on #12 too',
        REPO,
      ),
    ).toEqual([12, 186, 216]);
    expect(
      issueDependencies('Depends on https://github.com/acme/widgets/issues/30. Not #31.', REPO),
    ).toEqual([30]);
  });

  it("ignores other repos' references, the issue itself, and bodies without the phrase", () => {
    expect(
      issueDependencies(
        'Depends on other/repo#5, https://github.com/other/repo/issues/6 and #7',
        REPO,
        7,
      ),
    ).toEqual([]);
    expect(issueDependencies('Blocked by #5', REPO, 7)).toEqual([]);
    expect(issueDependencies(null, REPO)).toEqual([]);
  });

  it('holds an approved issue while a dependency is open, and only asks when it would queue', async () => {
    let asked = 0;
    const open = async () => {
      asked++;
      return [12];
    };
    const approved = issue({ labels: [DEFAULT_APPROVAL_LABEL] });
    const g = gate({ events: [labeledBy(MAINTAINER)] });
    expect(await issueQueueVerdict(g.gate, approved, OFF, { openDependencies: open })).toEqual({
      queue: false,
      reason: 'waiting',
      openDependencies: [12],
    });
    expect(
      await issueQueueVerdict(g.gate, approved, OFF, { openDependencies: async () => [] }),
    ).toEqual({
      queue: true,
      via: 'approval_label',
    });
    // Not approved: no dependency lookups at all.
    asked = 0;
    await issueQueueVerdict(gate().gate, issue(), OFF, { openDependencies: open });
    expect(asked).toBe(0);
  });

  it('cancels a queued task that starts waiting, and re-creates it when released', () => {
    const queued: ExistingIssueTask = {
      id: 't1',
      status: 'queued',
      body: 'b',
      cancelReason: null,
      createdAt: new Date(),
    };
    const held = planIssueTask({
      verdict: { queue: false, reason: 'waiting', openDependencies: [3] },
      existing: [queued],
      body: 'b',
      trigger: 'passive',
    });
    expect(held).toEqual({ kind: 'cancel', ids: ['t1'], reason: CANCEL_REASON_ISSUE_WAITING });
    const released = planIssueTask({
      verdict: { queue: true, via: 'approval_label' },
      existing: [{ ...queued, status: 'cancelled', cancelReason: CANCEL_REASON_ISSUE_WAITING }],
      body: 'b',
      trigger: 'passive',
    });
    expect(released).toEqual({ kind: 'create' });
  });
});

describe('issue labels pick a budget profile', () => {
  const PROFILES = ['default', 'research', 'quick'];

  it('tags the task title with the first declared profile a label names', () => {
    const body = issueTaskBody(
      { number: 9, title: 'Find the roof points', labels: [{ name: 'Research' }, 'quick'] },
      { budgetProfiles: PROFILES },
    );
    expect(body.split('\n')[0]).toBe('[research] Find the roof points');
    expect(parseIntentBudgetTag(body)).toBe('research');
  });

  it('never tags with default, unknown labels or without profiles', () => {
    expect(issueBudgetProfile(['default', 'bug'], PROFILES)).toBeNull();
    expect(issueBudgetProfile(['research'], [])).toBeNull();
    expect(issueTaskBody({ number: 4, title: 'Only a title', labels: ['research'] })).toBe(
      'Only a title\n\nFrom GitHub issue #4',
    );
  });
});

describe('priority order and run-order rank', () => {
  const ORDER = ['Mobile web', 'Phone performance', 'bug'];

  it('normalizes the priority order: lines or arrays, trimmed, no blanks or repeats', () => {
    expect(priorityOrderOrDefault(' Mobile web \n\nmobile WEB\nbug')).toEqual([
      'Mobile web',
      'bug',
    ]);
    expect(priorityOrderOrDefault(['a', 7, '', 'b'])).toEqual(['a', 'b']);
    expect(priorityOrderOrDefault(undefined)).toEqual([]);
    expect(issueIntakeSettings({}).priorityOrder).toEqual([]);
    expect(issueIntakeSettings({ priorityOrder: ['Mobile web'] }).priorityOrder).toEqual([
      'Mobile web',
    ]);
  });

  it('ranks by the first entry naming the milestone or a label, then by issue number', () => {
    const mw = issueQueueRank({ number: 127, milestone: { title: 'mobile web' } }, ORDER);
    const mw2 = issueQueueRank({ number: 135, milestone: { title: 'Mobile web' } }, ORDER);
    const pf = issueQueueRank({ number: 2, milestone: { title: 'Phone performance' } }, ORDER);
    const bug = issueQueueRank({ number: 1, labels: [{ name: 'Bug' }] }, ORDER);
    expect(mw).toBe(127);
    expect([mw, mw2, pf, bug].every((r) => r !== null)).toBe(true);
    expect(mw! < mw2! && mw2! < pf! && pf! < bug!).toBe(true);
    // An issue in an early milestone that also has a later label keeps the early band.
    expect(
      issueQueueRank({ number: 9, milestone: { title: 'Mobile web' }, labels: ['bug'] }, ORDER),
    ).toBe(9);
  });

  it('leaves unmatched issues and empty orders unranked', () => {
    expect(issueQueueRank({ number: 5, milestone: { title: 'Finishes' } }, ORDER)).toBeNull();
    expect(issueQueueRank({ number: 5, milestone: { title: 'Mobile web' } }, [])).toBeNull();
  });

  it('updates a queued task whose rank changed, and only compares when a rank is given', () => {
    const queued: ExistingIssueTask = {
      id: 't1',
      status: 'queued',
      body: 'b',
      createdAt: new Date(),
      queueRank: null,
    };
    const verdict = { queue: true, via: 'approval_label' } as const;
    expect(
      planIssueTask({ verdict, existing: [queued], body: 'b', trigger: 'passive', queueRank: 127 }),
    ).toEqual({
      kind: 'update_body',
      id: 't1',
    });
    expect(
      planIssueTask({
        verdict,
        existing: [queued],
        body: 'b',
        trigger: 'passive',
        queueRank: null,
      }),
    ).toEqual({
      kind: 'none',
      reason: 'up_to_date',
    });
    expect(planIssueTask({ verdict, existing: [queued], body: 'b', trigger: 'passive' })).toEqual({
      kind: 'none',
      reason: 'up_to_date',
    });
  });
});
