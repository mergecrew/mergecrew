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
import type { StartBranchUpdate } from '../src/branch-update.js';
import type { BranchUpdateAttempt } from '@mergecrew/domain';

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

describe('runAutoMergeJob: branch updates', () => {
  const BOT = 'mergecrew@org-1.mergecrew.dev';
  const conflicting = (n: number, over: Partial<PullRequestSnapshot> = {}) =>
    snapshot(n, { mergeable: 'conflicting', headAuthorEmail: BOT, ...over }, null);

  function updateStore(
    candidates: AutoMergeCandidate[],
    attempts: Record<string, BranchUpdateAttempt[]> = {},
    t: AutoMergeTarget = target,
  ): AutoMergeStore {
    return {
      ...store(candidates, t),
      async listBranchUpdates(_t, ids) {
        return new Map(ids.filter((id) => attempts[id]).map((id) => [id, attempts[id]!]));
      },
    };
  }

  function withStarts(s: AutoMergeStore, vcs: AutoMergeVcs) {
    const started: StartBranchUpdate[] = [];
    const d = deps(s, vcs);
    return {
      started,
      deps: {
        ...d.deps,
        startBranchUpdate: async (req: StartBranchUpdate) => {
          started.push(req);
          return `update-${req.prNumber}`;
        },
      },
    };
  }

  it('starts a branch update for an approved PR that conflicts with its base', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(5)] });
    const d = withStarts(updateStore([candidate(5, { workflowRunId: 'wfr-5' })]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(gh.merges).toEqual([]);
    expect(r?.updates).toEqual([{ changesetId: 'cs-5', prNumber: 5, runId: 'update-5' }]);
    expect(d.started).toEqual([
      {
        organizationId: 'org-1',
        projectId: 'proj-1',
        changesetId: 'cs-5',
        sourceRunId: 'run-5',
        sourceWorkflowRunId: 'wfr-5',
        prNumber: 5,
        prUrl: 'https://github.com/acme/widgets/pull/5',
        branch: 'mergecrew/run-5',
        baseBranch: 'main',
        previousHeadSha: 'sha-5',
        attempt: 1,
        why: 'conflicting',
      },
    ]);
  });

  it('while runs are paused, still merges approved PRs but starts no update run', async () => {
    const paused = { ...target, paused: true };
    const gh = fakeVcs({ snapshots: [conflicting(5), snapshot(6)] });
    const d = withStarts(updateStore([candidate(5), candidate(6)], {}, paused), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(gh.merges.map((m) => m.prNumber)).toEqual([6]);
    expect(d.started).toEqual([]);
    expect(r?.updates).toBeUndefined();
  });

  it('never updates unfinished work held for a later run to continue', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(5)] });
    const d = withStarts(
      updateStore([
        candidate(5, { approvals: [{ resolvedAt: null, resolution: null, reason: 'unfinished' }] }),
      ]),
      gh.vcs,
    );
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(gh.merges).toEqual([]);
    expect(d.started).toEqual([]);
    expect(r?.updates ?? []).toEqual([]);
  });

  it('leaves clean PRs alone and still merges them', async () => {
    const gh = fakeVcs({
      snapshots: [snapshot(6, { mergeable: 'mergeable', headAuthorEmail: BOT })],
    });
    const d = withStarts(updateStore([candidate(6)]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r?.merged?.prNumber).toBe(6);
    expect(d.started).toEqual([]);
  });

  it('skips a branch a person pushed to', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(7, { headAuthorEmail: 'dev@example.com' })] });
    const d = withStarts(updateStore([candidate(7)]), gh.vcs);
    await runAutoMergeJob(JOB, d.deps);
    expect(d.started).toEqual([]);
  });

  it('gives up after the attempts on the same head, one update at a time', async () => {
    const failed: BranchUpdateAttempt = {
      previousHeadSha: 'sha-8',
      status: 'failed',
      handedBack: false,
    };
    const gh = fakeVcs({ snapshots: [conflicting(8), conflicting(9)] });
    const d = withStarts(
      updateStore([candidate(8), candidate(9)], {
        'cs-8': [failed, failed, failed],
        'cs-9': [{ previousHeadSha: 'old', status: 'running', handedBack: false }],
      }),
      gh.vcs,
    );
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(d.started).toEqual([]);
    expect(r?.updates).toEqual([]);
  });

  it('retries a head with attempts left, numbering the attempt', async () => {
    const failed: BranchUpdateAttempt = {
      previousHeadSha: 'sha-8',
      status: 'failed',
      handedBack: false,
    };
    const gh = fakeVcs({ snapshots: [conflicting(8)] });
    const d = withStarts(updateStore([candidate(8)], { 'cs-8': [failed] }), gh.vcs);
    await runAutoMergeJob(JOB, d.deps);
    expect(d.started.map((s) => s.attempt)).toEqual([2]);
  });

  it('starts at most one update per pass, oldest PR first', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(1), conflicting(2)] });
    const d = withStarts(updateStore([candidate(1), candidate(2)]), gh.vcs);
    await runAutoMergeJob(JOB, d.deps);
    expect(d.started.map((s) => s.prNumber)).toEqual([1]);
  });

  it('does not update unreviewed PRs or ones from unfinished runs', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(1), conflicting(2)] });
    const d = withStarts(
      updateStore([candidate(1, { reviewApproved: false }), candidate(2, { runDone: false })]),
      gh.vcs,
    );
    await runAutoMergeJob(JOB, d.deps);
    expect(d.started).toEqual([]);
  });

  it('in `behind` mode reads the merge state of PRs that are otherwise clean', async () => {
    const gh = fakeVcs({
      snapshots: [snapshot(3, { mergeable: 'mergeable', headAuthorEmail: BOT }, 'pending')],
    });
    const states: number[] = [];
    gh.vcs.getPullRequestMergeState = async (_repo, n) => {
      states.push(n);
      return 'behind';
    };
    const d = withStarts(
      updateStore([candidate(3)], {}, { ...target, updateBranches: 'behind' }),
      gh.vcs,
    );
    await runAutoMergeJob(JOB, d.deps);
    expect(states).toEqual([3]);
    expect(d.started.map((s) => s.why)).toEqual(['behind']);

    // The default mode never asks.
    states.length = 0;
    const d2 = withStarts(updateStore([candidate(3)]), gh.vcs);
    await runAutoMergeJob(JOB, d2.deps);
    expect(states).toEqual([]);
    expect(d2.started).toEqual([]);
  });

  describe('CI failed after the base moved', () => {
    // No textual conflict, but CI on the merge with the base failed.
    const failingPr = (n: number, over: Partial<PullRequestSnapshot> = {}) => ({
      ...snapshot(n, { mergeable: 'mergeable', headAuthorEmail: BOT, ...over }),
      ci: {
        state: 'failing' as const,
        checks: [
          {
            name: 'test',
            workflowName: 'ci',
            status: 'completed' as const,
            conclusion: 'failure',
            url: null,
            startedAt: null,
            completedAt: null,
          },
          {
            name: 'lint',
            workflowName: 'ci',
            status: 'completed' as const,
            conclusion: 'success',
            url: null,
            startedAt: null,
            completedAt: null,
          },
        ],
      },
    });

    function withCompare(vcs: AutoMergeVcs, behindBy: number, baseSha = 'base-2') {
      const calls: Array<{ branch: string; head: string }> = [];
      vcs.compareWithBranch = async (_repo, branch, head) => {
        calls.push({ branch, head });
        return { behindBy, aheadBy: 1, baseSha, mergeBaseSha: 'base-1' };
      };
      return calls;
    }

    it('updates an approved PR whose CI failed while it is behind its base', async () => {
      const gh = fakeVcs({ snapshots: [failingPr(5)] });
      const calls = withCompare(gh.vcs, 2);
      const d = withStarts(updateStore([candidate(5)]), gh.vcs);
      const r = await runAutoMergeJob(JOB, d.deps);
      expect(gh.merges).toEqual([]);
      expect(calls).toEqual([{ branch: 'main', head: 'sha-5' }]);
      expect(r?.updates).toEqual([{ changesetId: 'cs-5', prNumber: 5, runId: 'update-5' }]);
      expect(d.started).toEqual([
        expect.objectContaining({
          prNumber: 5,
          previousHeadSha: 'sha-5',
          baseBranch: 'main',
          attempt: 1,
          why: 'behind_failing',
          baseSha: 'base-2',
          failingChecks: ['ci / test'],
        }),
      ]);
    });

    it('leaves a failing PR that is not behind its base alone', async () => {
      const gh = fakeVcs({ snapshots: [failingPr(5)] });
      withCompare(gh.vcs, 0);
      const d = withStarts(updateStore([candidate(5)]), gh.vcs);
      await runAutoMergeJob(JOB, d.deps);
      expect(d.started).toEqual([]);
    });

    it('never compares a green PR, and leaves it alone', async () => {
      const gh = fakeVcs({
        snapshots: [snapshot(5, { mergeable: 'mergeable', headAuthorEmail: BOT }, 'pending')],
      });
      const calls = withCompare(gh.vcs, 3);
      const d = withStarts(updateStore([candidate(5)]), gh.vcs);
      await runAutoMergeJob(JOB, d.deps);
      expect(calls).toEqual([]);
      expect(d.started).toEqual([]);
    });

    it('does not retry the same (head, base), and skips the compare when nothing would start', async () => {
      const tried: BranchUpdateAttempt = {
        previousHeadSha: 'sha-5',
        baseSha: 'base-2',
        status: 'done',
        handedBack: false,
      };
      const gh = fakeVcs({ snapshots: [failingPr(5)] });
      withCompare(gh.vcs, 2, 'base-2');
      const d = withStarts(updateStore([candidate(5)], { 'cs-5': [tried] }), gh.vcs);
      await runAutoMergeJob(JOB, d.deps);
      expect(d.started).toEqual([]);

      // The base moved again: one more try on the new pair.
      withCompare(gh.vcs, 3, 'base-3');
      const d2 = withStarts(updateStore([candidate(5)], { 'cs-5': [tried] }), gh.vcs);
      await runAutoMergeJob(JOB, d2.deps);
      expect(d2.started).toEqual([
        expect.objectContaining({ why: 'behind_failing', baseSha: 'base-3', attempt: 2 }),
      ]);

      // Handed back: not even a compare call.
      const gh3 = fakeVcs({ snapshots: [failingPr(5)] });
      const calls = withCompare(gh3.vcs, 2);
      const d3 = withStarts(
        updateStore([candidate(5)], { 'cs-5': [{ ...tried, handedBack: true }] }),
        gh3.vcs,
      );
      await runAutoMergeJob(JOB, d3.deps);
      expect(calls).toEqual([]);
      expect(d3.started).toEqual([]);
    });

    it('treats a failed compare call as not behind', async () => {
      const gh = fakeVcs({ snapshots: [failingPr(5)] });
      gh.vcs.compareWithBranch = async () => {
        throw new Error('boom');
      };
      const d = withStarts(updateStore([candidate(5)]), gh.vcs);
      await runAutoMergeJob(JOB, d.deps);
      expect(d.started).toEqual([]);
    });

    it('does nothing in `off` mode', async () => {
      const gh = fakeVcs({ snapshots: [failingPr(5)] });
      const calls = withCompare(gh.vcs, 2);
      const d = withStarts(
        updateStore([candidate(5)], {}, { ...target, updateBranches: 'off' }),
        gh.vcs,
      );
      await runAutoMergeJob(JOB, d.deps);
      expect(calls).toEqual([]);
      expect(d.started).toEqual([]);
    });
  });

  it('does nothing in `off` mode', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(5)] });
    const d = withStarts(
      updateStore([candidate(5)], {}, { ...target, updateBranches: 'off' }),
      gh.vcs,
    );
    await runAutoMergeJob(JOB, d.deps);
    expect(d.started).toEqual([]);
  });

  it('still refuses to merge an updated head the reviewers have not approved', async () => {
    // The update pushed sha-new; the approval is for the old head.
    const gh = fakeVcs({
      snapshots: [
        snapshot(4, { headSha: 'sha-new', mergeable: 'mergeable', headAuthorEmail: BOT }),
      ],
    });
    const d = withStarts(updateStore([candidate(4, { reviewedSha: 'sha-old' })]), gh.vcs);
    const r = await runAutoMergeJob(JOB, d.deps);
    expect(r?.merged).toBeNull();
    expect(gh.merges).toEqual([]);
    expect(d.started).toEqual([]);
  });

  it('a failing start does not fail the pass', async () => {
    const gh = fakeVcs({ snapshots: [conflicting(5)] });
    const d = deps(updateStore([candidate(5)]), gh.vcs);
    const r = await runAutoMergeJob(JOB, {
      ...d.deps,
      startBranchUpdate: async () => {
        throw new Error('db down');
      },
    });
    expect(r).toMatchObject({ checked: 1, merged: null });
  });
});
