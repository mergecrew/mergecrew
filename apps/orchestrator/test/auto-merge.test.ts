/**
 * mergecrew merging its own pull requests, against an in-memory store
 * and a fake GitHub (synthetic fixtures only).
 */
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import type {
  CiState,
  MergeOpts,
  PullRequestFile,
  PullRequestSnapshot,
} from '@mergecrew/adapters-vcs';
import {
  runAutoMergeJob,
  type AutoMergeCandidate,
  type AutoMergeStore,
  type AutoMergeTarget,
  type AutoMergeVcs,
} from '../src/auto-merge.js';

const logger = pino({ level: 'silent' });
const JOB = { organizationId: 'org-1', projectId: 'proj-1' };

const target: AutoMergeTarget = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  repo: { installationId: '11', repoId: '22', repoFullName: 'acme/widgets', defaultBranch: 'main' },
  threshold: 50,
  sensitivePaths: ['**/auth/**'],
};

function candidate(n: number, over: Partial<AutoMergeCandidate> = {}): AutoMergeCandidate {
  return {
    changesetId: `cs-${n}`,
    prNumber: n,
    branch: `mergecrew/run-${n}`,
    dailyRunId: `run-${n}`,
    workflowRunId: null,
    riskScore: 10,
    runDone: true,
    reviewApproved: true,
    approvals: [],
    ...over,
  };
}

function snapshot(
  n: number,
  over: Partial<PullRequestSnapshot> = {},
  ci: CiState | null = 'passing',
): PullRequestSnapshot {
  return {
    number: n,
    title: `Change ${n}`,
    url: `https://github.com/acme/widgets/pull/${n}`,
    state: 'open',
    isDraft: false,
    createdAt: null,
    mergedAt: null,
    closedAt: null,
    headBranch: `mergecrew/run-${n}`,
    baseBranch: 'main',
    headSha: `sha-${n}`,
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    ci: ci ? { state: ci, checks: [] } : null,
    ...over,
  };
}

const file = (path: string): PullRequestFile => ({
  path,
  oldPath: null,
  status: 'modified',
  additions: 5,
  deletions: 1,
  hunks: [],
});

function fakeVcs(opts: {
  snapshots: PullRequestSnapshot[];
  files?: Record<number, PullRequestFile[]>;
  mergeError?: Record<number, Error>;
}) {
  const merges: Array<{ prNumber: number; opts: MergeOpts }> = [];
  const fileCalls: number[] = [];
  const vcs: AutoMergeVcs = {
    async getPullRequestSnapshots(_repo, numbers, o) {
      expect(o).toEqual({ withChecks: true });
      return new Map(
        opts.snapshots.filter((s) => numbers.includes(s.number)).map((s) => [s.number, s]),
      );
    },
    async getPullRequestFiles(_repo, n) {
      fileCalls.push(n);
      return opts.files?.[n] ?? [file('src/app.ts')];
    },
    async mergePullRequest(_repo, n, o) {
      const err = opts.mergeError?.[n];
      if (err) throw err;
      merges.push({ prNumber: n, opts: o });
      return { sha: `merged-${n}`, merged: true };
    },
  };
  return { vcs, merges, fileCalls };
}

function store(
  candidates: AutoMergeCandidate[],
  t: AutoMergeTarget | null = target,
): AutoMergeStore {
  return {
    async loadTarget() {
      return t;
    },
    async listCandidates() {
      return candidates;
    },
  };
}

function deps(s: AutoMergeStore, vcs: AutoMergeVcs | null) {
  const events: any[] = [];
  return {
    events,
    deps: {
      logger,
      store: s,
      vcsFor: () => vcs,
      emit: async (e: unknown) => {
        events.push(e);
      },
    },
  };
}

describe('runAutoMergeJob', () => {
  it('merges the eligible pull request with its head sha and records it', async () => {
    const gh = fakeVcs({ snapshots: [snapshot(7)] });
    const d = deps(store([candidate(7)]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r?.merged).toEqual({ changesetId: 'cs-7', prNumber: 7, sha: 'merged-7' });
    expect(gh.merges).toEqual([{ prNumber: 7, opts: { method: 'squash', sha: 'sha-7' } }]);
    expect(d.events).toHaveLength(1);
    expect(d.events[0]).toMatchObject({
      organizationId: 'org-1',
      projectId: 'proj-1',
      changesetId: 'cs-7',
      dailyRunId: 'run-7',
      type: 'CHANGESET_MERGED',
      actor: { kind: 'system' },
      payload: { prNumber: 7, sha: 'merged-7' },
    });
  });

  it.each([
    ['closed', candidate(1), snapshot(1, { state: 'closed' })],
    ['merged', candidate(1), snapshot(1, { state: 'merged' })],
    ['draft', candidate(1), snapshot(1, { isDraft: true })],
    ['other base', candidate(1), snapshot(1, { baseBranch: 'release' })],
    ['foreign head', candidate(1), snapshot(1, { headBranch: 'feature/x' })],
    ['not reviewed', candidate(1, { reviewApproved: false }), snapshot(1)],
    ['approved at another commit', candidate(1, { reviewedSha: 'sha-old' }), snapshot(1)],
    ['run not done', candidate(1, { runDone: false }), snapshot(1)],
    ['ci pending', candidate(1), snapshot(1, {}, 'pending')],
    ['ci failing', candidate(1), snapshot(1, {}, 'failing')],
    ['no ci', candidate(1), snapshot(1, {}, 'none')],
    ['ci unreadable', candidate(1), snapshot(1, {}, null)],
    [
      'approval pending',
      candidate(1, { approvals: [{ resolvedAt: null, resolution: null }] }),
      snapshot(1),
    ],
    ['unscored', candidate(1, { riskScore: null }), snapshot(1)],
    ['over threshold', candidate(1, { riskScore: 80 }), snapshot(1)],
    ['no head sha', candidate(1), snapshot(1, { headSha: null })],
  ])('skips a pull request that is %s without reading its files', async (_label, c, s) => {
    const gh = fakeVcs({ snapshots: [s] });
    const d = deps(store([c]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r).toEqual({ checked: 1, merged: null });
    expect(gh.fileCalls).toEqual([]);
    expect(gh.merges).toEqual([]);
    expect(d.events).toEqual([]);
  });

  it('merges a pull request whose head is the reviewed commit', async () => {
    const gh = fakeVcs({ snapshots: [snapshot(4)] });
    const d = deps(store([candidate(4, { reviewedSha: 'sha-4' })]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r?.merged?.prNumber).toBe(4);
  });

  it.each([['.github/workflows/ci.yml'], ['src/auth/session.ts'], ['.npmrc']])(
    'skips a pull request touching %s',
    async (path) => {
      const gh = fakeVcs({
        snapshots: [snapshot(3)],
        files: { 3: [file('src/app.ts'), file(path)] },
      });
      const d = deps(store([candidate(3)]), gh.vcs);
      const r = await runAutoMergeJob(JOB, d.deps);
      expect(r?.merged).toBeNull();
      expect(gh.fileCalls).toEqual([3]);
      expect(gh.merges).toEqual([]);
    },
  );

  it('skips a pull request whose snapshot is missing', async () => {
    const gh = fakeVcs({ snapshots: [] });
    const r = await runAutoMergeJob(JOB, deps(store([candidate(4)]), gh.vcs).deps);
    expect(r).toEqual({ checked: 0, merged: null });
  });

  it('merges at most one pull request per pass, oldest candidate first', async () => {
    const gh = fakeVcs({ snapshots: [snapshot(1), snapshot(2)] });
    const d = deps(store([candidate(1), candidate(2)]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r?.merged?.prNumber).toBe(1);
    expect(gh.merges.map((m) => m.prNumber)).toEqual([1]);
    expect(d.events).toHaveLength(1);
  });

  it('moves on to the next pull request when a merge is refused', async () => {
    const moved = Object.assign(new Error('Head branch was modified'), { status: 409 });
    const gh = fakeVcs({ snapshots: [snapshot(1), snapshot(2)], mergeError: { 1: moved } });
    const d = deps(store([candidate(1), candidate(2)]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r?.merged?.prNumber).toBe(2);
    expect(d.events.map((e) => e.payload.prNumber)).toEqual([2]);
  });

  it('never throws: merge, snapshot and store errors are logged', async () => {
    const notMergeable = Object.assign(new Error('Pull Request is not mergeable'), { status: 405 });
    const gh = fakeVcs({ snapshots: [snapshot(1)], mergeError: { 1: notMergeable } });
    await expect(runAutoMergeJob(JOB, deps(store([candidate(1)]), gh.vcs).deps)).resolves.toEqual({
      checked: 1,
      merged: null,
    });

    const broken: AutoMergeVcs = {
      ...gh.vcs,
      async getPullRequestSnapshots() {
        throw new Error('GitHub is down');
      },
    };
    await expect(
      runAutoMergeJob(JOB, deps(store([candidate(1)]), broken).deps),
    ).resolves.toBeNull();

    const badStore: AutoMergeStore = {
      async loadTarget() {
        throw new Error('db down');
      },
      async listCandidates() {
        return [];
      },
    };
    await expect(runAutoMergeJob(JOB, deps(badStore, gh.vcs).deps)).resolves.toBeNull();
  });

  it('a failing event write does not undo or fail the merge', async () => {
    const gh = fakeVcs({ snapshots: [snapshot(1)] });
    const d = deps(store([candidate(1)]), gh.vcs);
    const r = await runAutoMergeJob(JOB, {
      ...d.deps,
      emit: async () => {
        throw new Error('db down');
      },
    });
    expect(r?.merged?.prNumber).toBe(1);
  });

  it('does nothing for a project that is off, or without a GitHub App', async () => {
    const gh = fakeVcs({ snapshots: [snapshot(1)] });
    expect(await runAutoMergeJob(JOB, deps(store([candidate(1)], null), gh.vcs).deps)).toBeNull();
    expect(await runAutoMergeJob(JOB, deps(store([candidate(1)]), null).deps)).toBeNull();
    expect(await runAutoMergeJob({}, deps(store([candidate(1)]), gh.vcs).deps)).toBeNull();
    expect(gh.merges).toEqual([]);
  });
});
