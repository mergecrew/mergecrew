/**
 * Approvals whose pull request was merged or closed outside the approval
 * flow get resolved, against an in-memory store and a fake GitHub
 * (synthetic fixtures only).
 */
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import type { PullRequestSnapshot } from '@mergecrew/adapters-vcs';
import { autoMergeDecision } from '@mergecrew/domain';
import {
  APPROVAL_SUPERSEDED_CLOSED,
  APPROVAL_SUPERSEDED_MERGED,
  handlePullRequestWebhook,
  prUrlInRepo,
  runApprovalPrSyncJob,
  supersededResolution,
  type ApprovalPrStore,
  type ApprovalPrTarget,
  type ApprovalPrVcs,
} from '../src/approval-pr-sync.js';

const logger = pino({ level: 'silent' });
const JOB = { organizationId: 'org-1', projectId: 'proj-1' };
const NOW = new Date(Date.UTC(2026, 0, 2, 12, 0, 0));

const target: ApprovalPrTarget = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  repo: { installationId: '11', repoId: '22', repoFullName: 'acme/widgets', defaultBranch: 'main' },
};

interface Row {
  id: string;
  prNumber: number;
  prUrl: string | null;
  resolvedAt: Date | null;
  resolvedByUserId: string | null;
  resolution: string | null;
}

function row(id: string, prNumber: number, over: Partial<Row> = {}): Row {
  return {
    id,
    prNumber,
    prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
    resolvedAt: null,
    resolvedByUserId: null,
    resolution: null,
    ...over,
  };
}

function memoryStore(rows: Row[], opts: { target?: ApprovalPrTarget | null } = {}) {
  const store: ApprovalPrStore = {
    async loadTarget() {
      return opts.target === undefined ? target : opts.target;
    },
    async listOpen(_t, prNumbers) {
      return rows
        .filter((r) => r.resolvedAt == null && (!prNumbers || prNumbers.includes(r.prNumber)))
        .map((r) => ({ id: r.id, prNumber: r.prNumber, prUrl: r.prUrl }));
    },
    async resolve(_t, ids, resolution, at) {
      let n = 0;
      for (const r of rows) {
        if (ids.includes(r.id) && r.resolvedAt == null) {
          r.resolvedAt = at;
          r.resolvedByUserId = null;
          r.resolution = resolution;
          n++;
        }
      }
      return n;
    },
  };
  return store;
}

function snapshot(n: number, state: PullRequestSnapshot['state']): PullRequestSnapshot {
  return {
    number: n,
    title: `Change ${n}`,
    url: `https://github.com/acme/widgets/pull/${n}`,
    state,
    isDraft: false,
    createdAt: null,
    mergedAt: state === 'merged' ? '2026-01-02T00:00:00Z' : null,
    closedAt: state === 'open' ? null : '2026-01-02T00:00:00Z',
    headBranch: `mergecrew/run-${n}`,
    baseBranch: 'main',
    headSha: `sha-${n}`,
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    ci: null,
  };
}

function fakeVcs(states: Record<number, PullRequestSnapshot['state']>) {
  const calls: number[][] = [];
  const vcs: ApprovalPrVcs = {
    async getPullRequestSnapshots(_repo, prNumbers) {
      calls.push([...prNumbers]);
      const out = new Map<number, PullRequestSnapshot>();
      for (const n of prNumbers) {
        const s = states[n];
        if (s) out.set(n, snapshot(n, s));
      }
      return out;
    },
  };
  return { vcs, calls };
}

describe('supersededResolution', () => {
  it('maps a finished PR to its resolution and leaves an open one', () => {
    expect(supersededResolution('merged')).toBe('superseded_merged');
    expect(supersededResolution('closed')).toBe('superseded_closed');
    expect(supersededResolution('open')).toBeNull();
  });
});

describe('prUrlInRepo', () => {
  it("only trusts a PR number read against the PR's own repo", () => {
    expect(prUrlInRepo(null, 'acme/widgets')).toBe(true);
    expect(prUrlInRepo('https://github.com/Acme/Widgets/pull/3', 'acme/widgets')).toBe(true);
    expect(prUrlInRepo('https://github.com/acme/old-repo/pull/3', 'acme/widgets')).toBe(false);
    expect(prUrlInRepo('not a url', 'acme/widgets')).toBe(false);
  });
});

describe('approval-pr-sync job', () => {
  it('resolves approvals of merged and closed PRs and keeps open ones', async () => {
    const rows = [
      row('ar-merged', 1),
      row('ar-closed', 2),
      row('ar-open', 3),
      row('ar-merged-2', 1, { prUrl: null }),
    ];
    const { vcs, calls } = fakeVcs({ 1: 'merged', 2: 'closed', 3: 'open' });
    const res = await runApprovalPrSyncJob(JOB, {
      logger,
      store: memoryStore(rows),
      vcsFor: () => vcs,
      now: NOW,
    });
    expect(res).toEqual({ merged: 2, closed: 1 });
    expect(calls).toHaveLength(1);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['ar-merged']).toMatchObject({
      resolution: APPROVAL_SUPERSEDED_MERGED,
      resolvedAt: NOW,
      resolvedByUserId: null,
    });
    expect(byId['ar-merged-2']?.resolution).toBe(APPROVAL_SUPERSEDED_MERGED);
    expect(byId['ar-closed']?.resolution).toBe(APPROVAL_SUPERSEDED_CLOSED);
    expect(byId['ar-open']).toMatchObject({ resolution: null, resolvedAt: null });
  });

  it('makes no GitHub call when nothing is open', async () => {
    const { vcs, calls } = fakeVcs({});
    const res = await runApprovalPrSyncJob(JOB, {
      logger,
      store: memoryStore([row('done', 1, { resolvedAt: NOW, resolution: 'approve' })]),
      vcsFor: () => vcs,
    });
    expect(res).toEqual({ merged: 0, closed: 0 });
    expect(calls).toEqual([]);
  });

  it("skips approvals on another repo's PR and PRs GitHub didn't return", async () => {
    const rows = [
      row('other-repo', 1, { prUrl: 'https://github.com/acme/old/pull/1' }),
      row('missing', 9),
    ];
    const { vcs, calls } = fakeVcs({ 1: 'merged' });
    const res = await runApprovalPrSyncJob(JOB, {
      logger,
      store: memoryStore(rows),
      vcsFor: () => vcs,
    });
    expect(res).toEqual({ merged: 0, closed: 0 });
    expect(calls).toEqual([[9]]);
    expect(rows.every((r) => r.resolvedAt == null)).toBe(true);
  });

  it('does nothing without a connected GitHub repo or the GitHub App', async () => {
    const rows = [row('a', 1)];
    const { vcs, calls } = fakeVcs({ 1: 'merged' });
    expect(
      await runApprovalPrSyncJob(JOB, {
        logger,
        store: memoryStore(rows, { target: null }),
        vcsFor: () => vcs,
      }),
    ).toEqual({ merged: 0, closed: 0 });
    expect(
      await runApprovalPrSyncJob(JOB, { logger, store: memoryStore(rows), vcsFor: () => null }),
    ).toEqual({ merged: 0, closed: 0 });
    expect(calls).toEqual([]);
    expect(rows[0]?.resolvedAt).toBeNull();
  });

  it('never throws', async () => {
    const vcs: ApprovalPrVcs = {
      async getPullRequestSnapshots() {
        throw new Error('GitHub down');
      },
    };
    expect(
      await runApprovalPrSyncJob(JOB, {
        logger,
        store: memoryStore([row('a', 1)]),
        vcsFor: () => vcs,
      }),
    ).toBeNull();
    expect(await runApprovalPrSyncJob({}, { logger })).toBeNull();
  });
});

describe('pull_request webhook', () => {
  const payload = (action: string, number: number) => ({
    action,
    pull_request: { number, merged: true },
    installation: { id: 11 },
    repository: { id: 22 },
  });
  const route = async () => [{ organizationId: 'org-1', projectId: 'proj-1' }];

  it('syncs only the closed PR, reading its state from GitHub', async () => {
    const rows = [row('a', 5), row('b', 6)];
    // The payload says merged; GitHub says closed. GitHub wins.
    const { vcs, calls } = fakeVcs({ 5: 'closed', 6: 'merged' });
    const res = await handlePullRequestWebhook(payload('closed', 5), {
      logger,
      route,
      store: memoryStore(rows),
      vcsFor: () => vcs,
    });
    expect(res).toEqual({ merged: 0, closed: 1 });
    expect(calls).toEqual([[5]]);
    expect(rows[0]?.resolution).toBe(APPROVAL_SUPERSEDED_CLOSED);
    expect(rows[1]?.resolvedAt).toBeNull();
  });

  it('ignores other actions and bad payloads', async () => {
    const { vcs, calls } = fakeVcs({ 5: 'merged' });
    const deps = { logger, route, store: memoryStore([row('a', 5)]), vcsFor: () => vcs };
    expect(await handlePullRequestWebhook(payload('opened', 5), deps)).toEqual({
      merged: 0,
      closed: 0,
    });
    expect(await handlePullRequestWebhook(payload('closed', 0), deps)).toEqual({
      merged: 0,
      closed: 0,
    });
    expect(await handlePullRequestWebhook(null, deps)).toEqual({ merged: 0, closed: 0 });
    expect(calls).toEqual([]);
  });
});

describe('auto-merge reads a superseded approval as not approved', () => {
  it('skips with approval_rejected', () => {
    const decision = autoMergeDecision({
      pr: {
        state: 'open',
        isDraft: false,
        baseBranch: 'main',
        headBranch: 'mergecrew/run-1',
        ci: 'passing',
      },
      baseBranch: 'main',
      changesetBranch: 'mergecrew/run-1',
      reviewApproved: true,
      runDone: true,
      approvals: [{ resolvedAt: NOW, resolution: APPROVAL_SUPERSEDED_CLOSED }],
      riskScore: 1,
      threshold: 50,
      sensitivePaths: [],
      files: [],
    });
    expect(decision).toMatchObject({ merge: false, reason: 'approval_rejected' });
  });
});
