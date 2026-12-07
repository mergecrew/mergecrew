/**
 * Live PR snapshots for the changeset pages: batched GraphQL calls that
 * run in parallel on one read-only token, CI folded into one state, and a
 * fallback without CI when the App can't read checks.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authCalls: any[] = [];
let refuseChecks = false;
vi.mock('@octokit/auth-app', () => ({
  createAppAuth: () => async (req: any) => {
    authCalls.push(req);
    if (refuseChecks && req.permissions?.checks) throw new Error('permission checks not granted');
    return { token: 'ghs_scopedtoken' };
  },
}));

const kit = { graphql: vi.fn() };
vi.mock('@octokit/rest', () => ({ Octokit: vi.fn().mockImplementation(function () { return kit; }) }));

import {
  GitHubProvider,
  failingCheckNames,
  pullRequestStateOf,
  snapshotBatches,
  summarizeChecks,
} from '../src/github.js';
import type { CiCheck } from '../src/types.js';

const repo = { installationId: '42', repoId: '1234', repoFullName: 'acme/web', defaultBranch: 'main' };
const gh = () => new GitHubProvider({ appId: '1', privateKey: 'k' });

const prNode = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n,
  title: `PR ${n}`,
  url: `https://github.com/acme/web/pull/${n}`,
  state: 'OPEN',
  isDraft: false,
  createdAt: '2026-01-01T00:00:00Z',
  mergedAt: null,
  closedAt: null,
  additions: 10,
  deletions: 2,
  changedFiles: 3,
  headRefName: `mergecrew/${n}`,
  baseRefName: 'main',
  commits: {
    nodes: [
      {
        commit: {
          oid: 'sha' + n,
          checkSuites: {
            nodes: [
              {
                workflowRun: { workflow: { name: 'ci' } },
                checkRuns: {
                  nodes: [
                    { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'd', startedAt: '2026-01-01T00:01:00Z', completedAt: '2026-01-01T00:02:00Z' },
                  ],
                },
              },
              // A suite from an app that never runs anything: no runs, ignored.
              { workflowRun: null, checkRuns: { nodes: [] } },
            ],
          },
        },
      },
    ],
  },
  ...extra,
});

beforeEach(() => {
  authCalls.length = 0;
  refuseChecks = false;
  kit.graphql.mockReset();
});

describe('getPullRequestSnapshots', () => {
  it('reads many PRs in one query with a read-only, repo-scoped token', async () => {
    kit.graphql.mockResolvedValue({ repository: { pr5: prNode(5), pr6: prNode(6, { state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z' }) } });
    const out = await gh().getPullRequestSnapshots(repo, [5, 6, 6, -1]);
    expect(kit.graphql).toHaveBeenCalledTimes(1);
    const query = kit.graphql.mock.calls[0]![0] as string;
    expect(query).toContain('pr5: pullRequest(number: 5)');
    expect(query).toContain('pr6: pullRequest(number: 6)');
    expect(query).not.toContain('number: -1');
    expect(authCalls[0]).toMatchObject({
      repositoryIds: [1234],
      permissions: { contents: 'read', pull_requests: 'read', checks: 'read', metadata: 'read' },
    });
    expect(Object.values(authCalls[0].permissions)).not.toContain('write');
    expect(out.get(5)).toMatchObject({ state: 'open', additions: 10, deletions: 2, changedFiles: 3, headSha: 'sha5', ci: { state: 'failing' } });
    expect(out.get(5)!.ci!.checks).toHaveLength(1);
    expect(out.get(6)).toMatchObject({ state: 'merged', mergedAt: '2026-01-02T00:00:00Z' });
  });

  it('reads whether the PR merges cleanly and who authored its head', async () => {
    const head = (email: string) => ({ nodes: [{ commit: { oid: 'sha7', author: { email } } }] });
    kit.graphql.mockResolvedValue({
      repository: {
        pr7: prNode(7, { mergeable: 'CONFLICTING', commits: head('mergecrew@org.mergecrew.dev') }),
        pr8: prNode(8, { mergeable: 'MERGEABLE' }),
        pr9: prNode(9, { mergeable: 'UNKNOWN' }),
      },
    });
    const out = await gh().getPullRequestSnapshots(repo, [7, 8, 9]);
    expect(kit.graphql.mock.calls[0]![0]).toContain('mergeable');
    expect(kit.graphql.mock.calls[0]![0]).toContain('author { email }');
    expect(out.get(7)).toMatchObject({
      mergeable: 'conflicting',
      headAuthorEmail: 'mergecrew@org.mergecrew.dev',
    });
    expect(out.get(8)).toMatchObject({ mergeable: 'mergeable', headAuthorEmail: null });
    expect(out.get(9)!.mergeable).toBe('unknown');
  });

  it('keeps the PRs it found when one number does not exist', async () => {
    kit.graphql.mockRejectedValue(Object.assign(new Error('NOT_FOUND'), { data: { repository: { pr5: prNode(5), pr99: null } } }));
    const out = await gh().getPullRequestSnapshots(repo, [5, 99]);
    expect([...out.keys()]).toEqual([5]);
  });

  it('falls back to no CI when the App cannot read checks', async () => {
    refuseChecks = true;
    kit.graphql.mockResolvedValue({ repository: { pr5: prNode(5) } });
    const out = await gh().getPullRequestSnapshots(repo, [5]);
    expect(out.get(5)!.ci).toBeNull();
    expect(kit.graphql.mock.calls[0]![0]).not.toContain('checkSuites');
  });

  it('skips the call entirely for no PRs', async () => {
    expect((await gh().getPullRequestSnapshots(repo, [])).size).toBe(0);
    expect(kit.graphql).not.toHaveBeenCalled();
  });

  it('with withChecks: false asks for state only, with a token that has no checks permission', async () => {
    kit.graphql.mockResolvedValue({ repository: { pr5: prNode(5) } });
    const out = await gh().getPullRequestSnapshots(repo, [5], { withChecks: false });
    expect(kit.graphql).toHaveBeenCalledTimes(1);
    expect(kit.graphql.mock.calls[0]![0]).not.toContain('checkSuites');
    expect(authCalls).toHaveLength(1);
    expect(authCalls[0].permissions.checks).toBeUndefined();
    expect(out.get(5)).toMatchObject({ state: 'open', ci: null });
  });

  it('splits many PRs into even batches of at most 25', async () => {
    kit.graphql.mockImplementation(async (query: string) => {
      const nums = [...query.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`pr${n}`, prNode(n)])) };
    });
    const numbers = Array.from({ length: 53 }, (_, i) => i + 1);
    const out = await gh().getPullRequestSnapshots(repo, numbers, { withChecks: false });
    expect(kit.graphql).toHaveBeenCalledTimes(3);
    const sizes = kit.graphql.mock.calls.map(
      (c) => [...(c[0] as string).matchAll(/: pullRequest\(/g)].length,
    );
    expect(sizes.sort()).toEqual([17, 18, 18]);
    expect(out.size).toBe(53);
    expect(snapshotBatches(Array.from({ length: 25 }, (_, i) => i))).toHaveLength(1);
    expect(snapshotBatches(Array.from({ length: 26 }, (_, i) => i)).map((b) => b.length)).toEqual([
      13, 13,
    ]);
  });

  it('runs the batches in parallel and mints one token for all of them', async () => {
    let inFlight = 0;
    let peak = 0;
    kit.graphql.mockImplementation(async (query: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      const nums = [...query.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`pr${n}`, prNode(n)])) };
    });
    const numbers = Array.from({ length: 100 }, (_, i) => i + 1);
    const out = await gh().getPullRequestSnapshots(repo, numbers);
    expect(kit.graphql).toHaveBeenCalledTimes(4);
    expect(peak).toBe(4);
    expect(authCalls).toHaveLength(1);
    expect(out.get(100)!.ci).toMatchObject({ state: 'failing' });
  });

  it('tries the checks token once, then every batch falls back to one read-only token', async () => {
    refuseChecks = true;
    kit.graphql.mockImplementation(async (query: string) => {
      const nums = [...query.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`pr${n}`, prNode(n)])) };
    });
    const out = await gh().getPullRequestSnapshots(
      repo,
      Array.from({ length: 60 }, (_, i) => i + 1),
    );
    expect(out.size).toBe(60);
    expect(authCalls.map((c) => Boolean(c.permissions.checks))).toEqual([true, false]);
    expect(kit.graphql).toHaveBeenCalledTimes(3);
    for (const [q] of kit.graphql.mock.calls) expect(q).not.toContain('checkSuites');
  });

  it('fails the call when a batch fails', async () => {
    kit.graphql.mockImplementation(async (query: string) => {
      if (query.includes('pr40:')) throw new Error('boom');
      const nums = [...query.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`pr${n}`, prNode(n)])) };
    });
    await expect(
      gh().getPullRequestSnapshots(
        repo,
        Array.from({ length: 50 }, (_, i) => i + 1),
        { withChecks: false },
      ),
    ).rejects.toThrow('boom');
  });
});

describe('pullRequestStateOf', () => {
  it('maps merged, closed, draft and open PRs', async () => {
    kit.graphql.mockResolvedValue({
      repository: {
        pr6: prNode(6, { state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' }),
        pr7: prNode(7, { state: 'CLOSED' }),
        pr8: prNode(8),
        pr9: prNode(9, { isDraft: true }),
      },
    });
    const out = await gh().getPullRequestSnapshots(repo, [6, 7, 8, 9], { withChecks: false });
    expect(Object.fromEntries([...out].map(([n, pr]) => [n, pullRequestStateOf(pr)]))).toEqual({
      6: 'merged',
      7: 'closed',
      8: 'open',
      9: 'draft',
    });
  });

  it('only an open PR counts as draft', () => {
    expect(pullRequestStateOf({ state: 'closed', isDraft: true })).toBe('closed');
  });
});

describe('getPullRequestDetail', () => {
  it('adds body, commits and per-file stats', async () => {
    kit.graphql.mockResolvedValue({
      repository: {
        pullRequest: prNode(5, {
          body: 'hello',
          commits: {
            nodes: [{ commit: { oid: 'abc', messageHeadline: 'feat: x', messageBody: '', committedDate: '2026-01-01T00:00:00Z', url: 'https://github.com/acme/web/commit/abc' } }],
          },
          files: { nodes: [{ path: 'src/a.ts', additions: 3, deletions: 1, changeType: 'MODIFIED' }] },
        }),
      },
    });
    const pr = await gh().getPullRequestDetail(repo, 5);
    expect(pr).toMatchObject({
      number: 5,
      body: 'hello',
      commits: [{ sha: 'abc', headline: 'feat: x' }],
      files: [{ path: 'src/a.ts', additions: 3, deletions: 1, changeType: 'modified' }],
    });
  });

  it('returns null for a missing PR', async () => {
    kit.graphql.mockResolvedValue({ repository: { pullRequest: null } });
    expect(await gh().getPullRequestDetail(repo, 5)).toBeNull();
  });
});

describe('summarizeChecks', () => {
  const run = (over: Partial<CiCheck>): CiCheck => ({
    name: 'test',
    workflowName: 'ci',
    status: 'completed',
    conclusion: 'success',
    url: null,
    startedAt: '2026-01-01T00:00:00Z',
    completedAt: '2026-01-01T00:01:00Z',
    ...over,
  });

  it('is none without runs', () => {
    expect(summarizeChecks([]).state).toBe('none');
  });

  it('a green re-run replaces an earlier failure', () => {
    const s = summarizeChecks([
      run({ conclusion: 'failure', startedAt: '2026-01-01T00:00:00Z' }),
      run({ conclusion: 'success', startedAt: '2026-01-01T01:00:00Z' }),
    ]);
    expect(s.state).toBe('passing');
    expect(s.checks).toHaveLength(1);
  });

  it('failing beats pending; pending beats passing', () => {
    expect(summarizeChecks([run({ name: 'a', conclusion: 'failure' }), run({ name: 'b', status: 'in_progress', conclusion: null })]).state).toBe('failing');
    expect(summarizeChecks([run({ name: 'a' }), run({ name: 'b', status: 'queued', conclusion: null })]).state).toBe('pending');
    expect(summarizeChecks([run({ name: 'a' }), run({ name: 'b', conclusion: 'skipped' })]).state).toBe('passing');
  });
});

describe('failingCheckNames', () => {
  const check = (over: Partial<CiCheck>): CiCheck => ({
    name: 'test',
    workflowName: 'ci',
    status: 'completed',
    conclusion: 'success',
    url: null,
    startedAt: null,
    completedAt: null,
    ...over,
  });

  it('names the checks whose latest run failed', () => {
    const ci = summarizeChecks([
      check({ name: 'test', conclusion: 'failure', startedAt: '2026-01-01T00:00:00Z' }),
      check({ name: 'lint', conclusion: 'success' }),
      check({ name: 'e2e', workflowName: null, conclusion: 'timed_out' }),
      check({ name: 'build', status: 'in_progress', conclusion: null }),
      // Re-run of a failure that passed: not failing.
      check({ name: 'flaky', conclusion: 'failure', startedAt: '2026-01-01T00:00:00Z' }),
      check({ name: 'flaky', conclusion: 'success', startedAt: '2026-01-01T00:05:00Z' }),
    ]);
    expect(failingCheckNames(ci).sort()).toEqual(['ci / test', 'e2e']);
    expect(failingCheckNames(null)).toEqual([]);
  });
});
