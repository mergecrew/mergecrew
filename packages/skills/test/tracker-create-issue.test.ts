/**
 * `tracker.create_issue` guards: per-run cap, duplicate titles, the
 * proposed label (never the approval label) and size limits. Synthetic
 * fixtures only.
 */
import { describe, expect, it } from 'vitest';
import type { CreateIssueInput, TrackerProvider } from '@mergecrew/adapters-tracker';
import { findStockSkill } from '../src/catalog.js';
import { issueLabels, type IssueFilingPolicy } from '../src/stock/tracker.js';

function fakeTracker(open: Array<{ id: string; title: string }> = []) {
  const created: CreateIssueInput[] = [];
  let listCalls = 0;
  const tracker: TrackerProvider = {
    id: 'github-issues',
    async listIssues() {
      return [];
    },
    async listOpenIssueTitles() {
      listCalls++;
      return open;
    },
    async createIssue(input) {
      created.push(input);
      open.push({ id: String(100 + created.length), title: input.title });
      return { id: String(100 + created.length), title: input.title, labels: input.labels ?? [], createdAt: '' };
    },
    async commentIssue() {},
  };
  return { tracker, created, listCalls: () => listCalls };
}

/** Same counting rules as the runner's policy, in memory. */
function policy(max: number, filedBefore = 0, queueLabel?: string): IssueFilingPolicy {
  let used = filedBefore;
  return {
    maxPerRun: max,
    proposedLabel: 'mergecrew:proposed',
    approvalLabel: 'mergecrew:ready',
    ...(queueLabel ? { queueLabel } : {}),
    async reserve() {
      if (used >= max) return false;
      used++;
      return true;
    },
    release() {
      used--;
    },
  };
}

const skill = findStockSkill('tracker.create_issue')!;
const ctx = (tracker: TrackerProvider, p?: IssueFilingPolicy): any => ({
  adapters: { tracker },
  config: p ? { issueFiling: p } : {},
});

describe('tracker.create_issue', () => {
  it('labels agent issues as proposed and never approved', async () => {
    const t = fakeTracker();
    await skill.execute(
      { title: 'Add retry to export job', body: 'Exports fail on timeouts.', labels: ['bug', 'Mergecrew:Ready'] },
      ctx(t.tracker, policy(5)),
    );
    expect(t.created[0]).toEqual({
      title: 'Add retry to export job',
      body: 'Exports fail on timeouts.',
      labels: ['bug', 'mergecrew:proposed'],
    });
  });

  it('backlog mode with queueBacklogIssues on: also applies the approval label', async () => {
    const t = fakeTracker();
    const out = await skill.execute(
      { title: 'Add CSV export to reports', body: 'Goal: ...', labels: ['enhancement'] },
      ctx(t.tracker, policy(5, 0, 'mergecrew:ready')),
    );
    expect(t.created[0]!.labels).toEqual(['enhancement', 'mergecrew:proposed', 'mergecrew:ready']);
    // The recorded output carries the labels: the issue sync reads them back.
    expect((out.output as { labels: string[] }).labels).toContain('mergecrew:ready');
  });

  it('stops at the per-run cap', async () => {
    const t = fakeTracker();
    const p = policy(2);
    await skill.execute({ title: 'First follow-up' }, ctx(t.tracker, p));
    await skill.execute({ title: 'Second unrelated thing' }, ctx(t.tracker, p));
    await expect(skill.execute({ title: 'Third separate item' }, ctx(t.tracker, p))).rejects.toThrow(
      /already filed the most issues it may \(2\)/,
    );
    expect(t.created).toHaveLength(2);
    // The cap is checked before any GitHub call.
    expect(t.listCalls()).toBe(2);
  });

  it('counts issues filed by earlier steps of the run, and 0 turns filing off', async () => {
    const t = fakeTracker();
    await expect(skill.execute({ title: 'Anything' }, ctx(t.tracker, policy(5, 5)))).rejects.toThrow(/not filed/);
    await expect(skill.execute({ title: 'Anything' }, ctx(t.tracker, policy(0)))).rejects.toThrow(/not filed/);
    expect(t.created).toEqual([]);
  });

  it('does not file a duplicate of an open issue, and gives the slot back', async () => {
    const t = fakeTracker([{ id: '42', title: 'Export job should retry on timeout' }]);
    const p = policy(1);
    await expect(
      skill.execute({ title: 'Export job should retry on timeout!' }, ctx(t.tracker, p)),
    ).rejects.toThrow('not filed. Open issue #42 already has a similar title.');
    await skill.execute({ title: 'Dark mode for settings page' }, ctx(t.tracker, p));
    expect(t.created.map((c) => c.title)).toEqual(['Dark mode for settings page']);
  });

  it('refuses empty, long titles and long bodies', async () => {
    const t = fakeTracker();
    await expect(skill.execute({ title: '   ' }, ctx(t.tracker, policy(5)))).rejects.toThrow(/title/);
    await expect(skill.execute({ title: 'x'.repeat(121) }, ctx(t.tracker, policy(5)))).rejects.toThrow(/120/);
    await expect(
      skill.execute({ title: 'Fine', body: 'y'.repeat(4001) }, ctx(t.tracker, policy(5))),
    ).rejects.toThrow(/4000/);
    expect(t.created).toEqual([]);
  });

  it('tells the model to stay concise, product-level and secret-free', () => {
    expect(skill.description).toMatch(/concise and product-level/);
    expect(skill.description).toMatch(/never include secrets, credentials/);
    expect(skill.description).toMatch(/infrastructure/);
    expect(skill.description).toMatch(/internal URLs/);
    expect(skill.description).toMatch(/instead of writing BACKLOG \/ TODO \/ ROADMAP files/);
  });
});

describe('issueLabels', () => {
  it('keeps labels as given without a policy', () => {
    expect(issueLabels(['a', ' ', 3])).toEqual(['a']);
    expect(issueLabels(undefined)).toBeUndefined();
  });

  it('never drops the proposed or queue label for a long caller list', () => {
    const many = Array.from({ length: 15 }, (_, i) => `l${i}`);
    const base = { approvalLabel: 'ok', proposedLabel: 'prop' };
    const plain = issueLabels(many, base)!;
    expect(plain).toHaveLength(10);
    expect(plain).toContain('prop');
    const queued = issueLabels(many, { ...base, queueLabel: 'ok' })!;
    expect(queued).toHaveLength(10);
    expect(queued.slice(-2)).toEqual(['prop', 'ok']);
  });
});
