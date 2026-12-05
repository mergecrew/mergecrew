/**
 * Issues as the backlog: webhook + reconcile against an in-memory task
 * store and a fake GitHub (synthetic fixtures only).
 */
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import type { RawGitHubIssue } from '@mergecrew/adapters-tracker';
import {
  DEFAULT_APPROVAL_LABEL,
  DEFAULT_IN_PROGRESS_LABEL,
  GitHubTrustGate,
  issueIntakeSettings,
  type ExistingIssueTask,
  type GitHubIssueEvent,
} from '@mergecrew/domain';
import {
  handleIssuesWebhook,
  reconcileProjectIssues,
  runReconcileJob,
  reconcileCursorKey,
  RECONCILE_PAGE,
  type IssueSyncClient,
  type IssueTaskStore,
  type NewIssueTask,
} from '../src/github-issue-sync.js';
import type { IssueSyncTarget } from '../src/github-issue-client.js';

const logger = pino({ level: 'silent' });
const REPO = 'acme/widgets';
const MAINTAINER = { login: 'octo-maintainer', type: 'User' };
const STRANGER = { login: 'octo-stranger', type: 'User' };
const APP = { login: 'mergecrew[bot]', type: 'Bot' };
const ROLES: Record<string, string> = { 'octo-maintainer': 'admin' };

function target(config: Record<string, unknown> = {}): IssueSyncTarget {
  return {
    organizationId: 'org-1',
    projectId: 'proj-1',
    installationId: '11',
    repoId: '22',
    repoFullName: REPO,
    settings: issueIntakeSettings({ repoFullName: REPO, ...config }),
  };
}

interface Row extends ExistingIssueTask {
  sourceKey: string;
  issueUrl: string | null;
  issueNumber: number;
}

function memoryStore() {
  const rows: Row[] = [];
  let seq = 0;
  const store: IssueTaskStore = {
    async listForIssue(_projectId, sourceKey) {
      return rows.filter((r) => r.sourceKey === sourceKey).map((r) => ({ ...r }));
    },
    async create(t: NewIssueTask) {
      // Mirrors the partial unique index: one queued row per issue.
      if (rows.some((r) => r.sourceKey === t.sourceKey && r.status === 'queued')) return false;
      rows.push({
        id: `task-${++seq}`,
        status: 'queued',
        body: t.body,
        cancelReason: null,
        createdAt: new Date(Date.now() + seq),
        sourceKey: t.sourceKey,
        issueUrl: t.issueUrl,
        issueNumber: t.issueNumber,
        queueRank: t.queueRank ?? null,
      });
      return true;
    },
    async updateBody(id, body, _url, queueRank) {
      const r = rows.find((x) => x.id === id && x.status === 'queued');
      if (r) {
        r.body = body;
        if (queueRank !== undefined) r.queueRank = queueRank;
      }
    },
    async cancel(ids, reason) {
      for (const r of rows) {
        if (ids.includes(r.id) && r.status === 'queued') {
          r.status = 'cancelled';
          r.cancelReason = reason;
        }
      }
    },
  };
  return { rows, store };
}

function fakeGitHub(
  issues: Map<number, RawGitHubIssue>,
  events: Record<number, GitHubIssueEvent[]> = {},
) {
  const calls = { get: 0, list: 0, permission: 0 };
  const trust = new GitHubTrustGate(
    {
      async getPermission(login) {
        calls.permission++;
        return ROLES[login] ?? 'read';
      },
      async listIssueEvents(n) {
        return events[n] ?? [];
      },
    },
    { approvalLabel: DEFAULT_APPROVAL_LABEL, appBotLogin: 'mergecrew[bot]' },
  );
  const client: IssueSyncClient = {
    trust,
    async getIssueRaw(n) {
      calls.get++;
      const i = issues.get(n);
      return i ? { ...i } : null;
    },
    async listIssuesUpdatedSince(since, perPage = 100) {
      calls.list++;
      return [...issues.values()]
        .filter((i) => new Date(i.updated_at ?? 0) >= since)
        .sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)))
        .slice(0, perPage)
        .map((i) => ({ ...i }));
    },
  };
  return { client, calls };
}

const issue = (n: number, over: Partial<RawGitHubIssue> = {}): RawGitHubIssue => ({
  number: n,
  title: `Issue ${n}`,
  body: 'Details',
  state: 'open',
  html_url: `https://github.com/${REPO}/issues/${n}`,
  user: MAINTAINER,
  author_association: 'OWNER',
  labels: [],
  updated_at: '2026-01-01T10:00:00Z',
  ...over,
});

const hook = (action: string, i: RawGitHubIssue, extra: Record<string, unknown> = {}) => ({
  action,
  issue: i,
  sender: MAINTAINER,
  repository: { id: 22, full_name: REPO },
  installation: { id: 11 },
  ...extra,
});

function deps(
  t: IssueSyncTarget,
  gh: ReturnType<typeof fakeGitHub>,
  mem: ReturnType<typeof memoryStore>,
) {
  return {
    logger,
    loadTargets: async () => [t],
    clientFor: async () => gh.client,
    storeFor: () => mem.store,
  };
}

const approved = (n: number) =>
  issue(n, { user: STRANGER, author_association: 'NONE', labels: [DEFAULT_APPROVAL_LABEL] });
const labeledByMaintainer: GitHubIssueEvent[] = [
  { event: 'labeled', label: { name: DEFAULT_APPROVAL_LABEL }, actor: MAINTAINER },
];

describe('issues webhook', () => {
  it('a maintainer adding the approval label queues one task, idempotently', async () => {
    const issues = new Map([[5, approved(5)]]);
    const gh = fakeGitHub(issues, { 5: labeledByMaintainer });
    const mem = memoryStore();
    const t = target();
    const payload = hook('labeled', approved(5), { label: { name: DEFAULT_APPROVAL_LABEL } });

    const first = await handleIssuesWebhook(payload, deps(t, gh, mem));
    expect(first[0]?.action.kind).toBe('create');
    // Redelivery, and the matching `opened` event: still one task.
    await handleIssuesWebhook(payload, deps(t, gh, mem));
    await handleIssuesWebhook(hook('opened', approved(5)), deps(t, gh, mem));
    expect(mem.rows).toHaveLength(1);
    expect(mem.rows[0]).toMatchObject({
      status: 'queued',
      sourceKey: 'github:issue:acme/widgets#5',
      issueNumber: 5,
      issueUrl: `https://github.com/${REPO}/issues/5`,
    });
    expect(mem.rows[0]!.body).toBe(
      `Issue 5\n\nDetails\n\nFrom GitHub issue #5: https://github.com/${REPO}/issues/5`,
    );
  });

  it('a label added by a non-maintainer queues nothing', async () => {
    const issues = new Map([[6, approved(6)]]);
    const events = {
      6: [{ event: 'labeled', label: { name: DEFAULT_APPROVAL_LABEL }, actor: STRANGER }],
    };
    const gh = fakeGitHub(issues, events);
    const mem = memoryStore();
    await handleIssuesWebhook(
      hook('labeled', approved(6), { sender: STRANGER, label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(target(), gh, mem),
    );
    expect(mem.rows).toHaveLength(0);
  });

  it('maintainer-opened issues queue only with auto-queue on; App-opened never', async () => {
    const issues = new Map([
      [1, issue(1)],
      [2, issue(2, { user: APP, labels: ['mergecrew:proposed'] })],
    ]);
    const off = memoryStore();
    await handleIssuesWebhook(hook('opened', issue(1)), deps(target(), fakeGitHub(issues), off));
    expect(off.rows).toHaveLength(0);

    const on = memoryStore();
    const t = target({ autoQueueMaintainerIssues: true });
    await handleIssuesWebhook(hook('opened', issue(1)), deps(t, fakeGitHub(issues), on));
    await handleIssuesWebhook(hook('opened', issues.get(2)!), deps(t, fakeGitHub(issues), on));
    expect(on.rows.map((r) => r.issueNumber)).toEqual([1]);
  });

  it('costs no GitHub call for an unlabeled issue when auto-queue is off', async () => {
    const issues = new Map([[3, issue(3)]]);
    const gh = fakeGitHub(issues);
    await handleIssuesWebhook(hook('edited', issue(3)), deps(target(), gh, memoryStore()));
    await handleIssuesWebhook(
      hook('labeled', issue(3), { label: { name: 'bug' } }),
      deps(target(), gh, memoryStore()),
    );
    expect(gh.calls).toEqual({ get: 0, list: 0, permission: 0 });
  });

  it('editing the issue updates a still-queued task body', async () => {
    const issues = new Map([[7, approved(7)]]);
    const gh = fakeGitHub(issues, { 7: labeledByMaintainer });
    const mem = memoryStore();
    await handleIssuesWebhook(
      hook('labeled', approved(7), { label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(target(), gh, mem),
    );
    issues.set(7, { ...approved(7), title: 'Better title', body: 'New details' });
    // The payload can be stale; the sync re-reads the issue.
    await handleIssuesWebhook(hook('edited', approved(7)), deps(target(), gh, mem));
    expect(mem.rows).toHaveLength(1);
    expect(mem.rows[0]!.body.startsWith('Better title\n\nNew details')).toBe(true);
  });

  it('closing the issue or removing the label cancels a still-queued task', async () => {
    const issues = new Map([
      [8, approved(8)],
      [9, approved(9)],
    ]);
    const gh = fakeGitHub(issues, { 8: labeledByMaintainer, 9: labeledByMaintainer });
    const mem = memoryStore();
    const t = target();
    for (const n of [8, 9]) {
      await handleIssuesWebhook(
        hook('labeled', approved(n), { label: { name: DEFAULT_APPROVAL_LABEL } }),
        deps(t, gh, mem),
      );
    }
    issues.set(8, { ...approved(8), state: 'closed' });
    await handleIssuesWebhook(hook('closed', issues.get(8)!), deps(t, gh, mem));
    issues.set(9, { ...approved(9), labels: [] });
    await handleIssuesWebhook(
      hook('unlabeled', issues.get(9)!, { label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(t, gh, mem),
    );
    expect(mem.rows.map((r) => [r.issueNumber, r.status, r.cancelReason])).toEqual([
      [8, 'cancelled', 'issue_closed'],
      [9, 'cancelled', 'issue_not_approved'],
    ]);
  });

  it('a late `edited` after `closed` does not requeue (the issue is re-read)', async () => {
    const issues = new Map([[10, { ...approved(10), state: 'closed' }]]);
    const gh = fakeGitHub(issues, { 10: labeledByMaintainer });
    const mem = memoryStore();
    mem.rows.push({
      id: 'old',
      status: 'cancelled',
      cancelReason: 'issue_closed',
      body: 'x',
      createdAt: new Date(0),
      sourceKey: 'github:issue:acme/widgets#10',
      issueUrl: null,
      issueNumber: 10,
    });
    await handleIssuesWebhook(hook('edited', approved(10)), deps(target(), gh, mem));
    expect(mem.rows).toHaveLength(1);
  });

  it('a deleted issue cancels its queued task without a GitHub read', async () => {
    const issues = new Map([[12, approved(12)]]);
    const gh = fakeGitHub(issues, { 12: labeledByMaintainer });
    const mem = memoryStore();
    await handleIssuesWebhook(
      hook('labeled', approved(12), { label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(target(), gh, mem),
    );
    const before = gh.calls.get;
    await handleIssuesWebhook(hook('deleted', approved(12)), deps(target(), gh, mem));
    expect(gh.calls.get).toBe(before);
    expect(mem.rows[0]).toMatchObject({ status: 'cancelled', cancelReason: 'issue_closed' });
  });

  it('ignores pull requests and unrelated actions', async () => {
    const gh = fakeGitHub(new Map());
    expect(
      await handleIssuesWebhook(hook('locked', issue(1)), deps(target(), gh, memoryStore())),
    ).toEqual([]);
    expect(
      await handleIssuesWebhook(
        hook('opened', { ...issue(1), pull_request: {} }),
        deps(target(), gh, memoryStore()),
      ),
    ).toEqual([]);
  });
});

describe('issues someone else took', () => {
  const key = (n: number) => `github:issue:acme/widgets#${n}`;
  const approve = (
    t: IssueSyncTarget,
    gh: ReturnType<typeof fakeGitHub>,
    mem: ReturnType<typeof memoryStore>,
    n: number,
  ) =>
    handleIssuesWebhook(
      hook('labeled', approved(n), { label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(t, gh, mem),
    );

  it('an assigned issue is not queued, even when a maintainer adds the approval label', async () => {
    const assigned = { ...approved(50), assignees: [STRANGER] };
    const gh = fakeGitHub(new Map([[50, assigned]]), { 50: labeledByMaintainer });
    const mem = memoryStore();
    const r = await approve(target(), gh, mem, 50);
    expect(r[0]?.action).toEqual({ kind: 'none', reason: 'not_queued' });
    expect(mem.rows).toHaveLength(0);
  });

  it('assigning cancels the queued task; unassigning queues it again', async () => {
    const issues = new Map([[51, approved(51)]]);
    const gh = fakeGitHub(issues, { 51: labeledByMaintainer });
    const mem = memoryStore();
    const t = target();
    await approve(t, gh, mem, 51);
    issues.set(51, { ...approved(51), assignees: [MAINTAINER], assignee: MAINTAINER });
    await handleIssuesWebhook(hook('assigned', issues.get(51)!), deps(t, gh, mem));
    expect(mem.rows.map((r) => [r.status, r.cancelReason])).toEqual([
      ['cancelled', 'issue_claimed'],
    ]);
    // Replays change nothing.
    await handleIssuesWebhook(hook('assigned', issues.get(51)!), deps(t, gh, mem));
    expect(mem.rows).toHaveLength(1);

    issues.set(51, { ...approved(51), assignees: [], assignee: null });
    await handleIssuesWebhook(hook('unassigned', issues.get(51)!), deps(t, gh, mem));
    expect(mem.rows.map((r) => r.status)).toEqual(['cancelled', 'queued']);
  });

  it("another project's in-progress label cancels the queued task; taking it off queues it again", async () => {
    const issues = new Map([[52, approved(52)]]);
    const gh = fakeGitHub(issues, { 52: labeledByMaintainer });
    const mem = memoryStore();
    const t = target();
    await approve(t, gh, mem, 52);
    issues.set(52, {
      ...approved(52),
      labels: [DEFAULT_APPROVAL_LABEL, DEFAULT_IN_PROGRESS_LABEL],
    });
    await handleIssuesWebhook(
      hook('labeled', issues.get(52)!, { sender: APP, label: { name: DEFAULT_IN_PROGRESS_LABEL } }),
      deps(t, gh, mem),
    );
    expect(mem.rows[0]).toMatchObject({ status: 'cancelled', cancelReason: 'issue_claimed' });

    issues.set(52, approved(52));
    await handleIssuesWebhook(
      hook('unlabeled', issues.get(52)!, {
        sender: APP,
        label: { name: DEFAULT_IN_PROGRESS_LABEL },
      }),
      deps(t, gh, mem),
    );
    expect(mem.rows.map((r) => r.status)).toEqual(['cancelled', 'queued']);
  });

  it("this project's own label doesn't count: a task handed back to the queue stays queued", async () => {
    const issues = new Map([
      [53, { ...approved(53), labels: [DEFAULT_APPROVAL_LABEL, DEFAULT_IN_PROGRESS_LABEL] }],
    ]);
    const gh = fakeGitHub(issues, { 53: labeledByMaintainer });
    const mem = memoryStore();
    mem.rows.push({
      id: 'planned',
      status: 'queued',
      cancelReason: null,
      body: issueBody(53),
      createdAt: new Date(0),
      sourceKey: key(53),
      issueUrl: null,
      issueNumber: 53,
      issueLabelState: 'added',
    });
    const r = await reconcileProjectIssues({
      target: target(),
      since: new Date(0),
      deps: deps(target(), gh, mem),
    });
    expect(r).toMatchObject({ cancelled: 0, created: 0 });
    expect(mem.rows[0]!.status).toBe('queued');
  });

  it('a run of this project holding the label never gets a second task while it works', async () => {
    const issues = new Map([
      [54, { ...approved(54), labels: [DEFAULT_APPROVAL_LABEL, DEFAULT_IN_PROGRESS_LABEL] }],
    ]);
    const gh = fakeGitHub(issues, { 54: labeledByMaintainer });
    const mem = memoryStore();
    mem.rows.push({
      id: 'running',
      status: 'picked_up',
      runActive: true,
      cancelReason: null,
      body: 'x',
      createdAt: new Date(0),
      sourceKey: key(54),
      issueUrl: null,
      issueNumber: 54,
      issueLabelState: 'added',
    });
    // A maintainer re-applying the approval label while the run works.
    const r = await approve(target(), gh, mem, 54);
    expect(r[0]?.action).toEqual({ kind: 'none', reason: 'run_active' });
    expect(mem.rows).toHaveLength(1);
  });

  it('other labels and the reconcile pass follow the same rule', async () => {
    const issues = new Map([
      [55, { ...approved(55), assignees: [STRANGER] }],
      [56, { ...approved(56), labels: [DEFAULT_APPROVAL_LABEL, DEFAULT_IN_PROGRESS_LABEL] }],
      [57, approved(57)],
    ]);
    const gh = fakeGitHub(issues, {
      55: labeledByMaintainer,
      56: labeledByMaintainer,
      57: labeledByMaintainer,
    });
    const mem = memoryStore();
    const r = await reconcileProjectIssues({
      target: target(),
      since: new Date(0),
      deps: deps(target(), gh, mem),
    });
    expect(r).toMatchObject({ checked: 3, created: 1 });
    expect(mem.rows.map((x) => x.issueNumber)).toEqual([57]);
  });
});

function issueBody(n: number): string {
  return `Issue ${n}\n\nDetails\n\nFrom GitHub issue #${n}: https://github.com/${REPO}/issues/${n}`;
}

describe('reconcile', () => {
  it('catches up on a missed label and a missed close in one list call', async () => {
    const issues = new Map([
      [20, approved(20)],
      [21, { ...approved(21), state: 'closed', updated_at: '2026-01-01T11:00:00Z' }],
      [22, issue(22, { user: STRANGER, author_association: 'NONE' })],
    ]);
    const gh = fakeGitHub(issues, { 20: labeledByMaintainer, 21: labeledByMaintainer });
    const mem = memoryStore();
    mem.rows.push({
      id: 'queued-21',
      status: 'queued',
      cancelReason: null,
      body: 'x',
      createdAt: new Date(0),
      sourceKey: 'github:issue:acme/widgets#21',
      issueUrl: null,
      issueNumber: 21,
    });
    const now = new Date('2026-01-01T12:00:00Z');
    const r = await reconcileProjectIssues({
      target: target(),
      since: new Date('2026-01-01T00:00:00Z'),
      deps: deps(target(), gh, mem),
      now,
    });
    expect(r).toMatchObject({ checked: 3, created: 1, cancelled: 1, updated: 0 });
    expect(r!.nextSince).toEqual(now);
    expect(gh.calls.list).toBe(1);
    expect(mem.rows.find((x) => x.issueNumber === 20)?.status).toBe('queued');
    expect(mem.rows.find((x) => x.issueNumber === 21)?.status).toBe('cancelled');
    expect(mem.rows.some((x) => x.issueNumber === 22)).toBe(false);

    // A second pass changes nothing.
    const again = await reconcileProjectIssues({
      target: target(),
      since: new Date(0),
      deps: deps(target(), gh, mem),
      now,
    });
    expect(again).toMatchObject({ created: 0, updated: 0, cancelled: 0 });
  });

  it('does not bring back a task a person cancelled or a run took', async () => {
    const issues = new Map([
      [30, approved(30)],
      [31, approved(31)],
    ]);
    const gh = fakeGitHub(issues, { 30: labeledByMaintainer, 31: labeledByMaintainer });
    const mem = memoryStore();
    const base = { body: 'x', createdAt: new Date(0), issueUrl: null };
    mem.rows.push(
      {
        ...base,
        id: 'a',
        status: 'cancelled',
        cancelReason: 'user',
        sourceKey: 'github:issue:acme/widgets#30',
        issueNumber: 30,
      },
      {
        ...base,
        id: 'b',
        status: 'picked_up',
        cancelReason: null,
        sourceKey: 'github:issue:acme/widgets#31',
        issueNumber: 31,
      },
    );
    const r = await reconcileProjectIssues({
      target: target(),
      since: new Date(0),
      deps: deps(target(), gh, mem),
    });
    expect(r).toMatchObject({ created: 0, cancelled: 0 });
    expect(mem.rows).toHaveLength(2);
  });

  it('resumes after a full page from the last issue read', async () => {
    const issues = new Map<number, RawGitHubIssue>();
    for (let n = 1; n <= RECONCILE_PAGE + 5; n++) {
      issues.set(n, issue(n, { updated_at: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString() }));
    }
    const gh = fakeGitHub(issues);
    const r = await reconcileProjectIssues({
      target: target(),
      since: new Date(0),
      deps: deps(target(), gh, memoryStore()),
    });
    expect(r!.checked).toBe(RECONCILE_PAGE);
    expect(r!.nextSince.toISOString()).toBe(issues.get(RECONCILE_PAGE)!.updated_at);
  });

  it('keeps a cursor per project between passes', async () => {
    const kv = new Map<string, string>();
    const redis = {
      async get(k: string) {
        return kv.get(k) ?? null;
      },
      async set(k: string, v: string) {
        kv.set(k, v);
        return 'OK';
      },
    };
    const gh = fakeGitHub(
      new Map([[40, { ...approved(40), updated_at: new Date().toISOString() }]]),
      { 40: labeledByMaintainer },
    );
    const mem = memoryStore();
    const t = target();
    const d = { ...deps(t, gh, mem), redis, loadTarget: async () => t };
    await runReconcileJob({ organizationId: 'org-1', projectId: 'proj-1' }, d);
    expect(kv.get(reconcileCursorKey('proj-1'))).toBeTruthy();
    expect(mem.rows).toHaveLength(1);
    expect(
      await runReconcileJob(
        { organizationId: 'org-1', projectId: 'proj-1' },
        { ...d, loadTarget: async () => null },
      ),
    ).toBeNull();
  });
});

describe('dependencies and budget-profile labels', () => {
  /** The fake GitHub, plus the open-issue list the sweep reads. */
  function withOpenList(gh: ReturnType<typeof fakeGitHub>, issues: Map<number, RawGitHubIssue>) {
    const client: IssueSyncClient = {
      ...gh.client,
      async listOpenIssuesRaw() {
        return {
          issues: [...issues.values()].filter((i) => i.state === 'open').map((i) => ({ ...i })),
          complete: true,
        };
      },
    };
    return { ...gh, client };
  }
  const dependent = (n: number, on: number[]) => ({
    ...approved(n),
    body: `Do the thing.\n\nDepends on: ${on.map((d) => `#${d}`).join(', ')}`,
  });

  it('an approved issue waits for its open dependency and is queued when the dependency closes', async () => {
    const issues = new Map<number, RawGitHubIssue>([
      [1, issue(1)],
      [2, dependent(2, [1])],
    ]);
    const gh = withOpenList(fakeGitHub(issues, { 2: labeledByMaintainer }), issues);
    const mem = memoryStore();
    const t = target();

    const r = await handleIssuesWebhook(
      hook('labeled', issues.get(2)!, { label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(t, gh, mem),
    );
    expect(r[0]?.action).toEqual({ kind: 'none', reason: 'not_queued' });
    expect(mem.rows).toHaveLength(0);

    // #1 closes: the closed webhook sweeps the dependents.
    issues.set(1, { ...issue(1), state: 'closed' });
    await handleIssuesWebhook(hook('closed', issues.get(1)!), deps(t, gh, mem));
    expect(mem.rows.map((row) => [row.issueNumber, row.status])).toEqual([[2, 'queued']]);

    // #1 reopens: #2 goes back to waiting.
    issues.set(1, issue(1));
    await handleIssuesWebhook(hook('reopened', issues.get(1)!), deps(t, gh, mem));
    expect(mem.rows.map((row) => [row.status, row.cancelReason])).toEqual([
      ['cancelled', 'issue_waiting'],
    ]);
  });

  it('the closed webhook releases dependents even while the open-issue list still shows the issue', async () => {
    const issues = new Map<number, RawGitHubIssue>([
      [1, issue(1)],
      [2, dependent(2, [1])],
    ]);
    const base = fakeGitHub(issues, { 2: labeledByMaintainer });
    // GitHub's list lags: it still has #1 as open after the close.
    const stale = [issue(1), dependent(2, [1])];
    const gh = {
      ...base,
      client: {
        ...base.client,
        async listOpenIssuesRaw() {
          return { issues: stale.map((i) => ({ ...i })), complete: true };
        },
      } as IssueSyncClient,
    };
    const mem = memoryStore();
    const t = target();
    issues.set(1, { ...issue(1), state: 'closed' });
    await handleIssuesWebhook(hook('closed', issues.get(1)!), deps(t, gh, mem));
    expect(mem.rows.map((row) => [row.issueNumber, row.status])).toEqual([[2, 'queued']]);
  });

  it('the reconcile pass queues approved issues it never saw change, oldest first, once their dependencies are closed', async () => {
    const old = '2025-01-01T00:00:00Z';
    const issues = new Map<number, RawGitHubIssue>([
      [3, { ...approved(3), updated_at: old }],
      [4, { ...dependent(4, [3]), updated_at: old }],
      [5, { ...dependent(5, [9]), updated_at: old }],
      [9, { ...issue(9), state: 'closed', updated_at: old }],
    ]);
    const gh = withOpenList(
      fakeGitHub(issues, {
        3: labeledByMaintainer,
        4: labeledByMaintainer,
        5: labeledByMaintainer,
      }),
      issues,
    );
    const mem = memoryStore();
    const t = target();
    const result = await reconcileProjectIssues({
      target: t,
      since: new Date('2026-01-01T00:00:00Z'),
      deps: deps(t, gh, mem),
    });
    expect(result).toMatchObject({ checked: 0, created: 2 });
    // #3 and #5 queue (#5's dependency is closed); #4 waits on #3.
    expect(mem.rows.map((r) => r.issueNumber)).toEqual([3, 5]);
    // A second pass changes nothing.
    await reconcileProjectIssues({
      target: t,
      since: new Date('2026-01-01T00:00:00Z'),
      deps: deps(t, gh, mem),
    });
    expect(mem.rows).toHaveLength(2);
  });

  it('a label naming a budget profile tags the task, and adding it later refreshes the queued task', async () => {
    const issues = new Map<number, RawGitHubIssue>([[6, approved(6)]]);
    const gh = fakeGitHub(issues, { 6: labeledByMaintainer });
    const mem = memoryStore();
    const t = { ...target(), budgetProfiles: ['default', 'research'] };
    await handleIssuesWebhook(
      hook('labeled', approved(6), { label: { name: DEFAULT_APPROVAL_LABEL } }),
      deps(t, gh, mem),
    );
    expect(mem.rows[0]?.body.split('\n')[0]).toBe('Issue 6');

    const tagged = { ...approved(6), labels: [DEFAULT_APPROVAL_LABEL, 'research'] };
    issues.set(6, tagged);
    const r = await handleIssuesWebhook(
      hook('labeled', tagged, { label: { name: 'research' } }),
      deps(t, gh, mem),
    );
    expect(r[0]?.action.kind).toBe('update_body');
    expect(mem.rows[0]?.body.split('\n')[0]).toBe('[research] Issue 6');
  });
});

describe('run order from the priority order', () => {
  it('ranks new tasks by milestone, and the sweep re-ranks queued ones when the order changes', async () => {
    const old = '2025-01-01T00:00:00Z';
    const issues = new Map<number, RawGitHubIssue>([
      [127, { ...approved(127), milestone: { title: 'Mobile web' }, updated_at: old }],
      [141, { ...approved(141), milestone: { title: 'Purchase tracker' }, updated_at: old }],
      [151, { ...approved(151), updated_at: old }],
    ]);
    const base = fakeGitHub(issues, {
      127: labeledByMaintainer,
      141: labeledByMaintainer,
      151: labeledByMaintainer,
    });
    const gh = {
      ...base,
      client: {
        ...base.client,
        async listOpenIssuesRaw() {
          return { issues: [...issues.values()].map((i) => ({ ...i })), complete: true };
        },
      } as IssueSyncClient,
    };
    const mem = memoryStore();
    const since = new Date('2026-01-01T00:00:00Z');
    const t = target({ priorityOrder: ['Mobile web', 'Purchase tracker'] });
    await reconcileProjectIssues({ target: t, since, deps: deps(t, gh, mem) });
    const rank = (n: number) => mem.rows.find((r) => r.issueNumber === n)?.queueRank;
    expect([rank(127), rank(141), rank(151)]).toEqual([127, 1_000_141, null]);

    // The owner moves Purchase tracker first: queued tasks follow on the next pass.
    const t2 = target({ priorityOrder: ['Purchase tracker', 'Mobile web'] });
    const r = await reconcileProjectIssues({ target: t2, since, deps: deps(t2, gh, mem) });
    expect(r?.updated).toBe(2);
    expect([rank(127), rank(141), rank(151)]).toEqual([1_000_127, 141, null]);
    expect(mem.rows).toHaveLength(3);
  });
});

describe('issues of merged pull requests', () => {
  function setup(mergedPrs: Record<number, string | null>) {
    const old = '2025-01-01T00:00:00Z';
    const issues = new Map<number, RawGitHubIssue>([
      [127, { ...approved(127), updated_at: old }],
      [128, { ...approved(128), body: 'Next step.\n\nDepends on: #127', updated_at: old }],
    ]);
    const base = fakeGitHub(issues, { 127: labeledByMaintainer, 128: labeledByMaintainer });
    const closedWith: Array<[number, string]> = [];
    const client: IssueSyncClient = {
      ...base.client,
      async listOpenIssuesRaw() {
        return {
          issues: [...issues.values()].filter((i) => i.state === 'open').map((i) => ({ ...i })),
          complete: true,
        };
      },
      async pullRequestMergedAt(n) {
        return mergedPrs[n] ?? null;
      },
      async closeIssueAsCompleted(n, comment) {
        closedWith.push([n, comment]);
        issues.set(n, { ...issues.get(n)!, state: 'closed' });
      },
    };
    return { issues, gh: { ...base, client }, closedWith };
  }
  const since = new Date('2026-01-01T00:00:00Z');

  it('closes the issue of a merged PR and releases the issues waiting on it in the same pass', async () => {
    const { issues, gh, closedWith } = setup({ 250: '2026-12-04T21:04:39Z' });
    const mem = memoryStore();
    const t = target();
    const d = {
      ...deps(t, gh, mem),
      mergeCandidatesFor: async () => [{ issueNumber: 127, prNumber: 250 }],
    };
    const r = await reconcileProjectIssues({ target: t, since, deps: d });
    expect(closedWith.map(([n]) => n)).toEqual([127]);
    expect(closedWith[0]![1]).toContain('#250');
    expect(issues.get(127)?.state).toBe('closed');
    expect(r?.closed).toBe(1);
    // #127 is done; #128 no longer waits.
    expect(mem.rows.map((row) => row.issueNumber)).toEqual([128]);
  });

  it('leaves the issue open while its PR is open or closed unmerged', async () => {
    const { issues, gh, closedWith } = setup({ 250: null });
    const mem = memoryStore();
    const t = target();
    const d = {
      ...deps(t, gh, mem),
      mergeCandidatesFor: async () => [{ issueNumber: 127, prNumber: 250 }],
    };
    await reconcileProjectIssues({ target: t, since, deps: d });
    expect(closedWith).toEqual([]);
    expect(issues.get(127)?.state).toBe('open');
    // #127 itself is approved and ready; #128 still waits on it.
    expect(mem.rows.map((row) => row.issueNumber)).toEqual([127]);
  });
});

describe('queueBacklogIssues: issues a backlog-mode run filed', () => {
  // Filed by the App with the proposed and approval labels (backlog mode, setting on).
  const backlogIssue = (n: number) =>
    issue(n, { user: APP, labels: ['mergecrew:proposed', DEFAULT_APPROVAL_LABEL] });
  const labeledByApp: GitHubIssueEvent[] = [
    { event: 'labeled', label: { name: DEFAULT_APPROVAL_LABEL }, actor: APP },
  ];
  /** The store, plus which issues this project's backlog runs filed with the approval label. */
  function storeFiling(filed: number[]) {
    const mem = memoryStore();
    const asked: Array<Record<string, unknown>> = [];
    mem.store.filedByBacklogRun = async (a) => {
      asked.push(a);
      return filed.includes(a.number);
    };
    return { ...mem, asked };
  }
  const labeled = (n: number) =>
    hook('labeled', backlogIssue(n), { sender: APP, label: { name: DEFAULT_APPROVAL_LABEL } });

  it("setting on: queued when this project's backlog run filed it", async () => {
    const issues = new Map([[61, backlogIssue(61)]]);
    const mem = storeFiling([61]);
    await handleIssuesWebhook(
      labeled(61),
      deps(target({ queueBacklogIssues: true }), fakeGitHub(issues, { 61: labeledByApp }), mem),
    );
    expect(mem.rows.map((r) => r.issueNumber)).toEqual([61]);
    expect(mem.asked).toEqual([
      {
        projectId: 'proj-1',
        repoFullName: REPO,
        number: 61,
        approvalLabel: DEFAULT_APPROVAL_LABEL,
      },
    ]);
  });

  it('setting off (default): never queued, and the store is not asked', async () => {
    const issues = new Map([[62, backlogIssue(62)]]);
    const mem = storeFiling([62]);
    await handleIssuesWebhook(
      labeled(62),
      deps(target(), fakeGitHub(issues, { 62: labeledByApp }), mem),
    );
    expect(mem.rows).toHaveLength(0);
    expect(mem.asked).toHaveLength(0);
  });

  it('setting on: an App-labelled issue no backlog run of this project filed is not queued', async () => {
    const issues = new Map([[63, backlogIssue(63)]]);
    const mem = storeFiling([]);
    await handleIssuesWebhook(
      labeled(63),
      deps(target({ queueBacklogIssues: true }), fakeGitHub(issues, { 63: labeledByApp }), mem),
    );
    expect(mem.rows).toHaveLength(0);
  });
});
