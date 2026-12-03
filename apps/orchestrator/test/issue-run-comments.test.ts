/**
 * Run ↔ issue comments: one comment per run per issue, edited (never
 * re-posted) when the run fails or is cancelled. Synthetic fixtures.
 */
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { issueIntakeSettings } from '@mergecrew/domain';
import {
  desiredCommentState,
  planRunComment,
  runCommentBody,
  runPageUrl,
  syncRunIssueComments,
  type RunCommentClient,
  type RunCommentStore,
  type RunIssueTask,
} from '../src/issue-run-comments.js';
import type { IssueSyncTarget } from '../src/github-issue-client.js';

const logger = pino({ level: 'silent' });

const target: IssueSyncTarget = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  installationId: '11',
  repoId: '22',
  repoFullName: 'Acme/Widgets',
  settings: issueIntakeSettings({ repoFullName: 'Acme/Widgets' }),
};

function fixture(tasks: RunIssueTask[], status = 'running') {
  const run = { status, projectId: 'proj-1', orgSlug: 'acme', projectSlug: 'widgets' };
  const store: RunCommentStore = {
    async loadRun() {
      return run;
    },
    async issueTasks() {
      return tasks.map((t) => ({ ...t }));
    },
    async save(id, commentId, state) {
      const t = tasks.find((x) => x.id === id)!;
      t.issueCommentId = commentId;
      t.issueCommentState = state;
    },
  };
  const calls: Array<{ op: 'post' | 'edit'; target: number; body: string }> = [];
  let nextId = 100;
  let failEdit: number | null = null;
  const client: RunCommentClient = {
    async postComment(number, body) {
      calls.push({ op: 'post', target: number, body });
      return { id: nextId++ };
    },
    async editComment(id, body) {
      if (failEdit) throw Object.assign(new Error('gone'), { status: failEdit });
      calls.push({ op: 'edit', target: id, body });
    },
  };
  const deps = {
    logger,
    webBaseUrl: 'https://app.example.test/',
    store,
    loadTarget: async () => target,
    clientFor: async () => client,
  };
  return { run, tasks, calls, deps, setFailEdit: (s: number | null) => (failEdit = s) };
}

const task = (over: Partial<RunIssueTask> = {}): RunIssueTask => ({
  id: 't-1',
  sourceKey: 'github:issue:acme/widgets#12',
  issueCommentId: null,
  issueCommentState: null,
  ...over,
});

describe('run issue comments', () => {
  it('comments once when the run claims the task; replays change nothing', async () => {
    const f = fixture([task()]);
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ op: 'post', target: 12 });
    expect(f.calls[0]!.body).toContain('https://app.example.test/orgs/acme/projects/widgets/runs/run-1');
    expect(f.tasks[0]).toMatchObject({ issueCommentId: '100', issueCommentState: 'started' });
  });

  it('edits the same comment when the run fails, then stays quiet', async () => {
    const f = fixture([task()]);
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    f.run.status = 'failed';
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    expect(f.calls.map((c) => c.op)).toEqual(['post', 'edit']);
    expect(f.calls[1]).toMatchObject({ target: 100 });
    expect(f.calls[1]!.body).toMatch(/failed before finishing/);
    expect(f.tasks[0]!.issueCommentState).toBe('failed');
  });

  it('a run that ended before the claim comment posts one comment with the outcome', async () => {
    const f = fixture([task()], 'cancelled');
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.body).toMatch(/was cancelled/);
  });

  it('a successful run keeps its first comment', async () => {
    const f = fixture([task({ issueCommentId: '100', issueCommentState: 'started' })], 'done');
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    expect(f.calls).toEqual([]);
  });

  it('posts a fresh comment if the earlier one was deleted', async () => {
    const f = fixture([task({ issueCommentId: '100', issueCommentState: 'started' })], 'failed');
    f.setFailEdit(404);
    await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps);
    expect(f.calls.map((c) => c.op)).toEqual(['post']);
    expect(f.tasks[0]).toMatchObject({ issueCommentId: '100', issueCommentState: 'failed' });
  });

  it('skips issues on another repo and runs without issue tasks', async () => {
    const f = fixture([task({ sourceKey: 'github:issue:other/repo#3' })]);
    expect(await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, f.deps)).toEqual([]);
    const none = fixture([]);
    expect(await syncRunIssueComments({ organizationId: 'org-1', runId: 'run-1' }, none.deps)).toEqual([]);
    expect([...f.calls, ...none.calls]).toEqual([]);
  });
});

describe('comment helpers', () => {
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
