/**
 * Run ↔ issue comments: one comment per run per issue, edited (never
 * re-posted) when the run fails or is cancelled. Synthetic fixtures.
 */
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { issueIntakeSettings } from '@mergecrew/domain';
import {
  claimConflict,
  desiredCommentState,
  planClaimLabel,
  planRunComment,
  runCommentBody,
  runPageUrl,
  syncRunIssueComments,
  type RunCommentClient,
  type RunCommentStore,
  type RunIssueTask,
} from '../src/issue-run-comments.js';
import type { IssueSyncTarget } from '../src/github-issue-client.js';
import type { RawGitHubIssue } from '@mergecrew/adapters-tracker';

const logger = pino({ level: 'silent' });

const target: IssueSyncTarget = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  installationId: '11',
  repoId: '22',
  repoFullName: 'Acme/Widgets',
  settings: issueIntakeSettings({ repoFullName: 'Acme/Widgets' }),
};

function fixture(
  tasks: RunIssueTask[],
  status = 'running',
  opts: { issue?: Partial<RawGitHubIssue> | null; dryRun?: boolean } = {},
) {
  const run = {
    status,
    projectId: 'proj-1',
    orgSlug: 'acme',
    projectSlug: 'widgets',
    openedPr: false,
    dryRun: opts.dryRun ?? false,
  };
  const released: Array<{ taskId: string; reason: string }> = [];
  const heldElsewhere = { value: false };
  const store: RunCommentStore = {
    async loadRun() {
      return { ...run };
    },
    async issueTasks() {
      return tasks.map((t) => ({ ...t }));
    },
    async save(id, commentId, state) {
      const t = tasks.find((x) => x.id === id)!;
      t.issueCommentId = commentId;
      t.issueCommentState = state;
    },
    async saveLabel(id, runId, state) {
      const t = tasks.find((x) => x.id === id)!;
      t.issueLabelState = state;
      t.issueLabelRunId = runId;
    },
    async labelHeldByProject() {
      return heldElsewhere.value;
    },
    async releaseTask(taskId, _runId, reason) {
      released.push({ taskId, reason });
    },
  };
  const calls: Array<{ op: 'post' | 'edit' | 'get' | 'add' | 'remove'; target: number; body?: string }> = [];
  let nextId = 100;
  let failEdit: number | null = null;
  const current: { issue: RawGitHubIssue | null } = {
    issue:
      opts.issue === null
        ? null
        : { number: 12, title: 'T', state: 'open', html_url: 'https://github.com/Acme/Widgets/issues/12', labels: [], ...opts.issue },
  };
  const client: RunCommentClient = {
    async postComment(number, body) {
      calls.push({ op: 'post', target: number, body });
      return { id: nextId++ };
    },
    async editComment(id, body) {
      if (failEdit) throw Object.assign(new Error('gone'), { status: failEdit });
      calls.push({ op: 'edit', target: id, body });
    },
    async getIssueRaw(number) {
      calls.push({ op: 'get', target: number });
      return current.issue ? { ...current.issue } : null;
    },
    async addLabel(number, label) {
      calls.push({ op: 'add', target: number, body: label });
    },
    async removeLabel(number, label) {
      calls.push({ op: 'remove', target: number, body: label });
    },
  };
  const cancels: Array<{ runId: string; reason: string }> = [];
  const deps = {
    logger,
    webBaseUrl: 'https://app.example.test/',
    store,
    loadTarget: async () => target,
    clientFor: async () => client,
    cancelRun: async (a: { runId: string; reason: string }) => {
      cancels.push({ runId: a.runId, reason: a.reason });
      run.status = 'cancelled';
      return true;
    },
  };
  return {
    run,
    tasks,
    calls,
    deps,
    cancels,
    released,
    heldElsewhere,
    current,
    ops: () => calls.map((c) => c.op),
    setFailEdit: (s: number | null) => (failEdit = s),
  };
}

const task = (over: Partial<RunIssueTask> = {}): RunIssueTask => ({
  id: 't-1',
  sourceKey: 'github:issue:acme/widgets#12',
  pickedUpRunId: 'run-1',
  issueCommentId: null,
  issueCommentState: null,
  issueLabelState: null,
  issueLabelRunId: null,
  ...over,
});

const sync = (f: ReturnType<typeof fixture>) => syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);

describe('run issue comments', () => {
  it('labels and comments once when the run claims the task; replays change nothing', async () => {
    const f = fixture([task()]);
    await sync(f);
    await sync(f);
    expect(f.ops()).toEqual(['get', 'add', 'post']);
    expect(f.calls[1]).toMatchObject({ target: 12, body: 'mergecrew:in-progress' });
    expect(f.calls[2]!.body).toContain('https://app.example.test/orgs/acme/projects/widgets/runs/run-1');
    expect(f.tasks[0]).toMatchObject({
      issueCommentId: '100',
      issueCommentState: 'started',
      issueLabelState: 'added',
      issueLabelRunId: 'run-1',
    });
  });

  it('a replay after the check passed adds the label without checking again', async () => {
    const f = fixture([task({ issueLabelState: 'checked', issueLabelRunId: 'run-1' })], 'running', {
      issue: { labels: ['mergecrew:in-progress'] },
    });
    await sync(f);
    expect(f.ops()).toEqual(['add', 'post']);
    expect(f.cancels).toEqual([]);
  });

  it('edits the same comment and takes the label off when the run fails, then stays quiet', async () => {
    const f = fixture([task()]);
    await sync(f);
    f.run.status = 'failed';
    await sync(f);
    await sync(f);
    expect(f.ops()).toEqual(['get', 'add', 'post', 'remove', 'edit']);
    expect(f.calls[4]).toMatchObject({ target: 100 });
    expect(f.calls[4]!.body).toMatch(/failed before finishing/);
    expect(f.tasks[0]).toMatchObject({ issueCommentState: 'failed', issueLabelState: 'removed' });
  });

  it('a cancelled run takes the label off too', async () => {
    const f = fixture([task({ issueLabelState: 'added', issueLabelRunId: 'run-1', issueCommentId: '100', issueCommentState: 'started' })], 'cancelled');
    await sync(f);
    expect(f.ops()).toEqual(['remove', 'edit']);
  });

  it('a run that ended before the claim comment posts one comment with the outcome and never labels', async () => {
    const f = fixture([task()], 'cancelled');
    await sync(f);
    expect(f.ops()).toEqual(['post']);
    expect(f.calls[0]!.body).toMatch(/was cancelled/);
    expect(f.tasks[0]!.issueLabelState).toBeNull();
  });

  it('a run that finished with a PR keeps its comment and the label', async () => {
    const f = fixture([task({ issueLabelState: 'added', issueLabelRunId: 'run-1', issueCommentId: '100', issueCommentState: 'started' })], 'done');
    f.run.openedPr = true;
    await sync(f);
    await sync(f);
    expect(f.calls).toEqual([]);
    expect(f.tasks[0]!.issueLabelState).toBe('kept');
  });

  it('a run that finished without a PR takes the label off and keeps its comment', async () => {
    const f = fixture([task({ issueLabelState: 'added', issueLabelRunId: 'run-1', issueCommentId: '100', issueCommentState: 'started' })], 'done');
    await sync(f);
    await sync(f);
    expect(f.ops()).toEqual(['remove']);
    expect(f.tasks[0]!.issueLabelState).toBe('removed');
  });

  it('a plan-only run that handed its task back still takes its label off', async () => {
    const f = fixture(
      [task({ pickedUpRunId: null, issueLabelState: 'added', issueLabelRunId: 'run-1', issueCommentId: '100', issueCommentState: 'started' })],
      'done',
    );
    await sync(f);
    expect(f.ops()).toEqual(['remove']);
  });

  it('a later run that claims the same task checks and labels again', async () => {
    const f = fixture([task({ issueLabelState: 'removed', issueLabelRunId: 'run-0', issueCommentId: '100', issueCommentState: 'started' })]);
    await sync(f);
    expect(f.ops()).toEqual(['get', 'add']);
    expect(f.tasks[0]).toMatchObject({ issueLabelState: 'added', issueLabelRunId: 'run-1' });
  });

  it('posts a fresh comment if the earlier one was deleted', async () => {
    const f = fixture([task({ issueCommentId: '100', issueCommentState: 'started' })], 'failed');
    f.setFailEdit(404);
    await sync(f);
    expect(f.ops()).toEqual(['post']);
    expect(f.tasks[0]).toMatchObject({ issueCommentId: '100', issueCommentState: 'failed' });
  });

  it('skips issues on another repo and runs without issue tasks', async () => {
    const f = fixture([task({ sourceKey: 'github:issue:other/repo#3' })]);
    expect(await sync(f)).toEqual([]);
    const none = fixture([]);
    expect(await sync(none)).toEqual([]);
    expect([...f.calls, ...none.calls]).toEqual([]);
  });
});

describe('claim re-check', () => {
  it('an issue someone was assigned to cancels the run and is left untouched', async () => {
    const f = fixture([task()], 'running', { issue: { assignees: [{ login: 'octo-human', type: 'User' }] } });
    const r = await sync(f);
    expect(r[0]).toMatchObject({ label: 'conflict' });
    expect(f.ops()).toEqual(['get']);
    expect(f.cancels).toEqual([{ runId: 'run-1', reason: 'issue_claimed' }]);
    expect(f.released).toEqual([{ taskId: 't-1', reason: 'issue_claimed' }]);
    expect(f.tasks[0]).toMatchObject({ issueLabelState: 'skipped', issueLabelRunId: 'run-1' });

    // The RUN_CANCELLED that follows, and any replay, still touch nothing.
    await sync(f);
    await sync(f);
    expect(f.ops()).toEqual(['get']);
    expect(f.cancels).toHaveLength(1);
  });

  it("another run's or project's in-progress label counts as taken; this project's own does not", async () => {
    const taken = fixture([task()], 'running', { issue: { labels: [{ name: 'mergecrew:in-progress' }] } });
    await sync(taken);
    expect(taken.cancels).toEqual([{ runId: 'run-1', reason: 'issue_claimed' }]);

    const ours = fixture([task()], 'running', { issue: { labels: [{ name: 'mergecrew:in-progress' }] } });
    ours.heldElsewhere.value = true;
    await sync(ours);
    expect(ours.cancels).toEqual([]);
    expect(ours.ops()).toEqual(['get', 'add', 'post']);
  });

  it('a closed or deleted issue cancels the run with its own reason', async () => {
    const closed = fixture([task()], 'running', { issue: { state: 'closed' } });
    await sync(closed);
    expect(closed.cancels).toEqual([{ runId: 'run-1', reason: 'issue_closed' }]);
    const gone = fixture([task()], 'running', { issue: null });
    await sync(gone);
    expect(gone.released).toEqual([{ taskId: 't-1', reason: 'issue_closed' }]);
    expect([...closed.ops(), ...gone.ops()]).toEqual(['get', 'get']);
  });
});

describe('dry run', () => {
  it('re-checks the issue but never labels or comments on it, through to the end of the run', async () => {
    const f = fixture([task()], 'running', { dryRun: true });
    const r = await sync(f);
    expect(r[0]).toMatchObject({ label: 'dry_run', plan: 'none' });
    expect(f.ops()).toEqual(['get']);
    expect(f.tasks[0]).toMatchObject({ issueLabelState: 'skipped', issueCommentId: null });

    f.run.status = 'failed';
    await sync(f);
    f.run.status = 'done';
    await sync(f);
    expect(f.ops()).toEqual(['get']);
    expect(f.cancels).toEqual([]);
  });

  it('a taken issue still cancels a dry run', async () => {
    const f = fixture([task()], 'running', { dryRun: true, issue: { state: 'closed' } });
    const r = await sync(f);
    expect(r[0]).toMatchObject({ label: 'conflict' });
    expect(f.cancels).toEqual([{ runId: 'run-1', reason: 'issue_closed' }]);
    expect(f.ops()).toEqual(['get']);
  });

  it('a dry run that ended before the claim posts no outcome comment', async () => {
    const f = fixture([task()], 'failed', { dryRun: true });
    await sync(f);
    expect(f.ops()).toEqual([]);
  });
});

describe('comment helpers', () => {
  it('plans the claim label from what this run already did', () => {
    expect(planClaimLabel(null, 'running', false)).toEqual({ kind: 'check' });
    expect(planClaimLabel('checked', 'running', false)).toEqual({ kind: 'add' });
    expect(planClaimLabel('added', 'running', false)).toEqual({ kind: 'none' });
    expect(planClaimLabel('added', 'failed', true)).toEqual({ kind: 'remove' });
    expect(planClaimLabel('added', 'cancelled', false)).toEqual({ kind: 'remove' });
    expect(planClaimLabel('added', 'done', true)).toEqual({ kind: 'keep', add: false });
    expect(planClaimLabel('checked', 'done', true)).toEqual({ kind: 'keep', add: true });
    expect(planClaimLabel('added', 'done', false)).toEqual({ kind: 'remove' });
    expect(planClaimLabel(null, 'done', true)).toEqual({ kind: 'none' });
    for (const s of ['skipped', 'removed', 'kept']) expect(planClaimLabel(s, 'running', false)).toEqual({ kind: 'none' });
  });

  it('claimConflict: closed first, then assignees, then a label held elsewhere', () => {
    const open = { number: 1, title: 't', state: 'open', html_url: '' };
    expect(claimConflict(null, 'busy', false)).toBe('issue_closed');
    expect(claimConflict({ ...open, state: 'closed', assignees: [{ login: 'x' }] }, 'busy', false)).toBe('issue_closed');
    expect(claimConflict({ ...open, assignee: { login: 'x' } }, 'busy', true)).toBe('issue_claimed');
    expect(claimConflict({ ...open, labels: ['Busy'] }, 'busy', false)).toBe('issue_claimed');
    expect(claimConflict({ ...open, labels: ['Busy'] }, 'busy', true)).toBeNull();
    expect(claimConflict(open, 'busy', false)).toBeNull();
  });

  it('maps run status to what the comment says', () => {
    expect(desiredCommentState('running')).toBe('started');
    expect(desiredCommentState('done')).toBe('started');
    expect(desiredCommentState('failed')).toBe('failed');
    expect(desiredCommentState('cancelled')).toBe('cancelled');
  });

  it('never goes back from an outcome to started', () => {
    expect(planRunComment({ commentId: '1', state: 'failed' }, 'started')).toEqual({ kind: 'none' });
    expect(planRunComment({ commentId: '1', state: 'started' }, 'cancelled')).toEqual({ kind: 'edit', commentId: '1' });
    expect(planRunComment({ commentId: null, state: null }, 'started')).toEqual({ kind: 'create' });
  });

  it('omits the link without a public web address, and keeps the text product-level', () => {
    expect(runPageUrl(undefined, 'a', 'b', 'r')).toBeNull();
    expect(runPageUrl('not a url', 'a', 'b', 'r')).toBeNull();
    const body = runCommentBody({ runId: 'r', state: 'failed', runUrl: null, approvalLabel: 'mergecrew:ready' });
    expect(body).toContain('<!-- mergecrew:run:r -->');
    expect(body).toContain('`mergecrew:ready`');
    expect(body).not.toMatch(/https?:/);
  });
});
