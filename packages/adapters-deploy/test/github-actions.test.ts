/**
 * Conformance test for the GitHub Actions deploy adapter (V2.2 follow-up, #198).
 *
 * Mocks @octokit/rest + @octokit/auth-app at the module seam (same shape
 * as packages/adapters-vcs/test/github.test.ts) instead of stubbing
 * fetch, since the adapter goes through Octokit. Validates the
 * DeployProvider contract via the helpers in `./conformance.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kitMock = {
  actions: {
    createWorkflowDispatch: vi.fn(),
    listWorkflowRuns: vi.fn(),
    listJobsForWorkflowRun: vi.fn(),
    getWorkflowRun: vi.fn(),
  },
  repos: {
    listDeployments: vi.fn(),
    listDeploymentStatuses: vi.fn(),
  },
};

const authCalls: unknown[] = [];
vi.mock('@octokit/auth-app', () => ({
  createAppAuth: () => async (args: unknown) => {
    authCalls.push(args);
    return { token: 'gh_test_token' };
  },
}));

vi.mock('@octokit/rest', () => ({
  // A regular function, not an arrow: the adapter calls `new Octokit()`,
  // and vitest 3+ mocks only construct with constructible implementations.
  Octokit: vi.fn().mockImplementation(function () {
    return kitMock;
  }),
}));

import {
  CORRELATION_INPUT,
  GitHubActionsProvider,
  createBoundGitHubActionsProvider,
} from '../src/github-actions.js';
import {
  expectValidHandle,
  expectValidStatus,
  makeTarget,
} from './conformance.js';

const target = makeTarget('github-actions', {
  installationId: '12345',
  repoFullName: 'acme/web',
  workflowFilename: 'deploy-dev.yml',
  inputsTemplate: { branch: '${ref.branch}' },
  urlResolution: 'pattern',
  urlPattern: 'https://${branch}.preview.example.com',
});

let provider: GitHubActionsProvider;

beforeEach(() => {
  provider = new GitHubActionsProvider({ appId: '1', privateKey: 'TEST' });
  for (const fn of [...Object.values(kitMock.actions), ...Object.values(kitMock.repos)]) {
    if (typeof fn === 'function' && 'mockReset' in fn) (fn as any).mockReset();
  }
  authCalls.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('GitHubActionsProvider — conformance (trigger + status)', () => {
  it('triggerDeploy returns a well-shaped DeployHandle', async () => {
    kitMock.actions.createWorkflowDispatch.mockResolvedValueOnce({ data: {} });
    // findRunByCorrelation: returns the most recent run as a fallback if
    // no job-name match. We keep the recent-run heuristic happy by giving
    // it one matching entry.
    kitMock.actions.listWorkflowRuns.mockResolvedValueOnce({
      data: {
        workflow_runs: [
          {
            id: 999,
            head_branch: 'main',
            created_at: new Date().toISOString(),
          },
        ],
      },
    });
    kitMock.actions.listJobsForWorkflowRun.mockResolvedValueOnce({
      data: {
        jobs: [{ name: 'mergecrew_correlation:abc', status: 'queued' }],
      },
    });

    const handle = await provider.triggerDeploy(target, {
      ref: 'sha123',
      branch: 'main',
      correlationId: 'abc',
    });
    expectValidHandle(handle, { targetId: target.id, correlationId: 'abc' });
    expect(handle.externalRunId).toBe('999');

    // The dispatch call passes the inputs template + correlation id.
    expect(kitMock.actions.createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'web',
        workflow_id: 'deploy-dev.yml',
        ref: 'main',
      }),
    );
  });

  it('getStatus maps every documented run conclusion to a valid DeployStatus', async () => {
    // getStatus needs a registered route; rememberRoute is called by the
    // runner immediately after triggerDeploy in production. We register
    // directly here to keep the test focused on status mapping.
    GitHubActionsProvider.rememberRoute(
      '999',
      'acme/web',
      Promise.resolve(kitMock as any),
    );

    const cases: Array<{
      runStatus: string;
      conclusion: string | null;
      expectedKind: string;
    }> = [
      { runStatus: 'queued', conclusion: null, expectedKind: 'in_progress' },
      { runStatus: 'in_progress', conclusion: null, expectedKind: 'in_progress' },
      { runStatus: 'completed', conclusion: 'success', expectedKind: 'success' },
      { runStatus: 'completed', conclusion: 'failure', expectedKind: 'failed' },
      { runStatus: 'completed', conclusion: 'cancelled', expectedKind: 'cancelled' },
      { runStatus: 'completed', conclusion: 'skipped', expectedKind: 'cancelled' },
      { runStatus: 'completed', conclusion: 'timed_out', expectedKind: 'failed' },
    ];

    for (const c of cases) {
      kitMock.actions.getWorkflowRun.mockResolvedValueOnce({
        data: {
          status: c.runStatus,
          conclusion: c.conclusion,
          updated_at: '2026-05-10T00:00:00Z',
        },
      });
      kitMock.actions.listJobsForWorkflowRun.mockResolvedValueOnce({
        data: { jobs: [{ name: 'build', status: c.runStatus, conclusion: c.conclusion }] },
      });
      const s = await provider.getStatus({
        externalRunId: '999',
        targetId: target.id,
        correlationId: 'c',
      });
      expect(s.kind, `runStatus=${c.runStatus} conclusion=${c.conclusion}`).toBe(c.expectedKind);
      expectValidStatus(s);
    }
  });

  it('getStatus returns "queued" when the externalRunId has no registered route', async () => {
    const s = await provider.getStatus({
      externalRunId: 'never-registered',
      targetId: target.id,
      correlationId: 'c',
    });
    expect(s.kind).toBe('queued');
  });
});

describe('GitHubActionsProvider — conformance (URL resolution + logs + rollback)', () => {
  it('resolveUrlForRef returns the configured pattern with substitutions', async () => {
    const url = await provider.resolveUrlForRef(target, 'feature-x');
    expect(url).toBe('https://feature-x.preview.example.com');
  });

  it('resolveUrlForRef returns the fixed URL when configured that way', async () => {
    const fixedTarget = makeTarget('github-actions', {
      installationId: '12345',
      repoFullName: 'acme/web',
      workflowFilename: 'deploy-prod.yml',
      inputsTemplate: {},
      urlResolution: 'fixed',
      urlFixed: 'https://prod.example.com',
    });
    const url = await provider.resolveUrlForRef(fixedTarget, 'sha');
    expect(url).toBe('https://prod.example.com');
  });

  it('resolveUrlForRef returns null for workflow_output mode in V1', async () => {
    const woTarget = makeTarget('github-actions', {
      installationId: '12345',
      repoFullName: 'acme/web',
      workflowFilename: 'deploy-prod.yml',
      inputsTemplate: {},
      urlResolution: 'workflow_output',
    });
    const url = await provider.resolveUrlForRef(woTarget, 'sha');
    expect(url).toBeNull();
  });

  it('fetchLogs returns LogChunks summarized from job conclusions', async () => {
    GitHubActionsProvider.rememberRoute(
      '888',
      'acme/web',
      Promise.resolve(kitMock as any),
    );
    kitMock.actions.getWorkflowRun.mockResolvedValueOnce({
      data: { status: 'completed', conclusion: 'success', updated_at: '2026-05-10T00:00:00Z' },
    });
    kitMock.actions.listJobsForWorkflowRun.mockResolvedValueOnce({
      data: {
        jobs: [
          { name: 'build', status: 'completed', conclusion: 'success', started_at: '2026-05-10T00:00:00Z', completed_at: '2026-05-10T00:01:00Z' },
          { name: 'deploy', status: 'completed', conclusion: 'success', started_at: '2026-05-10T00:01:00Z', completed_at: '2026-05-10T00:02:00Z' },
        ],
      },
    });
    const logs = await provider.fetchLogs(
      { externalRunId: '888', targetId: target.id, correlationId: 'c' },
      { tailLines: 10 },
    );
    expect(Array.isArray(logs)).toBe(true);
    expect(logs.length).toBe(2);
    expect(logs[0]?.line).toContain('build');
    expect(logs[1]?.line).toContain('deploy');
  });
});

describe('GitHubActionsProvider — observe mode (#259)', () => {
  const observeTarget = makeTarget('github-actions', {
    installationId: '12345',
    repoFullName: 'acme/web',
    workflowFilename: 'deploy-dev.yml',
    inputsTemplate: {},
    urlResolution: 'pattern',
    urlPattern: 'https://${branch}.preview.example.com',
    triggerMode: 'observe',
    observeFindTimeoutMs: 100,
  });

  it('returns a handle bound to the operator-initiated run id without dispatching', async () => {
    kitMock.actions.listWorkflowRuns.mockResolvedValueOnce({
      data: {
        workflow_runs: [
          { id: 4242, head_branch: 'feature-x', created_at: new Date().toISOString() },
        ],
      },
    });

    const handle = await provider.triggerDeploy(observeTarget, {
      ref: 'sha-abc',
      branch: 'feature-x',
      correlationId: 'cid-obs',
    });

    expectValidHandle(handle, { targetId: observeTarget.id, correlationId: 'cid-obs' });
    expect(handle.externalRunId).toBe('4242');
    expect(kitMock.actions.createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it('throws a clear error if no run materializes within the timeout', async () => {
    kitMock.actions.listWorkflowRuns.mockResolvedValue({ data: { workflow_runs: [] } });

    await expect(
      provider.triggerDeploy(observeTarget, {
        ref: 'sha-abc',
        branch: 'feature-x',
        correlationId: 'cid-obs',
      }),
    ).rejects.toThrow(/no workflow run for deploy-dev\.yml on branch feature-x/);
    expect(kitMock.actions.createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it('ignores stale runs from another branch even if they are recent', async () => {
    kitMock.actions.listWorkflowRuns.mockResolvedValue({
      data: {
        workflow_runs: [
          { id: 1, head_branch: 'main', created_at: new Date().toISOString() },
        ],
      },
    });

    await expect(
      provider.triggerDeploy(observeTarget, {
        ref: 'sha-abc',
        branch: 'feature-x',
        correlationId: 'cid-obs',
      }),
    ).rejects.toThrow(/no workflow run for deploy-dev\.yml on branch feature-x/);
  });
});

describe('GitHubActionsProvider — installation binding + token scope', () => {
  it('scopes the token to the target repo and refuses unbound installations before minting', async () => {
    authCalls.length = 0;
    kitMock.actions.createWorkflowDispatch.mockResolvedValue({ data: {} });
    kitMock.actions.listWorkflowRuns.mockResolvedValue({
      data: { workflow_runs: [{ id: 7, head_branch: 'main', created_at: new Date().toISOString() }] },
    });
    kitMock.actions.listJobsForWorkflowRun.mockResolvedValue({ data: { jobs: [{ name: 'cid-1' }] } });

    const seen: string[] = [];
    const bound = new GitHubActionsProvider({
      appId: '1',
      privateKey: 'TEST',
      authorizeInstallation: async (id) => {
        seen.push(id);
      },
    });
    await bound.triggerDeploy(target, { ref: 'sha', branch: 'main', correlationId: 'cid-1' });
    expect(seen).toEqual(['12345']);
    expect(authCalls).toEqual([
      expect.objectContaining({
        installationId: 12345,
        repositoryNames: ['web'],
        permissions: { actions: 'write', metadata: 'read' },
      }),
    ]);

    authCalls.length = 0;
    const unbound = new GitHubActionsProvider({
      appId: '1',
      privateKey: 'TEST',
      authorizeInstallation: async () => {
        throw new Error('installation not bound to org');
      },
    });
    await expect(unbound.triggerDeploy(target, { ref: 'sha', branch: 'main', correlationId: 'cid-2' })).rejects.toThrow(
      /not bound/,
    );
    expect(authCalls).toHaveLength(0);
  });
});

describe('createBoundGitHubActionsProvider', () => {
  it('requires an authorizeInstallation hook', () => {
    expect(() => createBoundGitHubActionsProvider({ appId: '1', privateKey: 'TEST' } as any)).toThrow(
      /authorizeInstallation is required/,
    );
    expect(
      createBoundGitHubActionsProvider({ appId: '1', privateKey: 'TEST', authorizeInstallation: async () => {} }),
    ).toBeInstanceOf(GitHubActionsProvider);
  });
});

describe('GitHubActionsProvider — surface', () => {
  it('exposes id "github-actions"', () => {
    expect(provider.id).toBe('github-actions');
  });
});

describe('GitHubActionsProvider — dispatch, status and URL (#1070)', () => {
  const sha = 'a'.repeat(40);
  const shaTarget = makeTarget('github-actions', {
    installationId: '12345',
    repoFullName: 'acme/web',
    workflowFilename: 'deploy-dev.yml',
    inputsTemplate: { branch: '${ref.branch}', commit: '${ref.sha}' },
    urlResolution: 'pattern',
    urlPattern: 'https://${branch}.preview.example.com/${sha}',
  });

  function oneRecentRun(id: number, branch: string) {
    kitMock.actions.listWorkflowRuns.mockResolvedValue({
      data: { workflow_runs: [{ id, head_branch: branch, created_at: new Date().toISOString() }] },
    });
    kitMock.actions.listJobsForWorkflowRun.mockResolvedValueOnce({
      data: { jobs: [{ name: 'deploy cid' }] },
    });
  }

  function finishedRun(conclusion: string, headSha = sha, headBranch = 'mergecrew/x') {
    kitMock.actions.getWorkflowRun.mockResolvedValueOnce({
      data: {
        status: 'completed',
        conclusion,
        updated_at: '2026-05-10T00:00:00Z',
        head_sha: headSha,
        head_branch: headBranch,
      },
    });
    kitMock.actions.listJobsForWorkflowRun.mockResolvedValueOnce({
      data: { jobs: [{ name: 'deploy', status: 'completed', conclusion }] },
    });
  }

  it('renders ${ref.sha} from the head commit and sends the correlation input', async () => {
    kitMock.actions.createWorkflowDispatch.mockResolvedValueOnce({ data: {} });
    oneRecentRun(501, 'mergecrew/x');
    await provider.triggerDeploy(shaTarget, {
      ref: sha,
      branch: 'mergecrew/x',
      correlationId: 'cid',
    });
    expect(kitMock.actions.createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: 'mergecrew/x',
        inputs: { branch: 'mergecrew/x', commit: sha, [CORRELATION_INPUT]: 'cid' },
      }),
    );
  });

  it('getStatus works right after triggerDeploy and success carries the URL', async () => {
    kitMock.actions.createWorkflowDispatch.mockResolvedValueOnce({ data: {} });
    oneRecentRun(502, 'mergecrew/x');
    const handle = await provider.triggerDeploy(shaTarget, {
      ref: sha,
      branch: 'mergecrew/x',
      correlationId: 'cid',
    });

    finishedRun('success');
    const s = await provider.getStatus(handle);
    expect(s).toEqual({
      kind: 'success',
      url: `https://mergecrew/x.preview.example.com/${sha}`,
      finishedAt: '2026-05-10T00:00:00Z',
    });

    finishedRun('success');
    const r = await provider.awaitCompletion(handle, 1_000, new AbortController().signal);
    expect(r.url).toBe(`https://mergecrew/x.preview.example.com/${sha}`);
  });

  it('retries without the correlation input when the workflow does not declare it, and warns', async () => {
    const err = Object.assign(
      new Error('Unexpected inputs provided: ["mergecrew_correlation_id"]'),
      {
        status: 422,
      },
    );
    kitMock.actions.createWorkflowDispatch
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce({ data: {} });
    oneRecentRun(503, 'mergecrew/x');
    const warnings: string[] = [];
    const p = new GitHubActionsProvider({
      appId: '1',
      privateKey: 'TEST',
      onWarning: (m) => warnings.push(m),
    });
    const handle = await p.triggerDeploy(shaTarget, {
      ref: sha,
      branch: 'mergecrew/x',
      correlationId: 'cid',
    });
    expect(handle.externalRunId).toBe('503');
    expect(kitMock.actions.createWorkflowDispatch).toHaveBeenCalledTimes(2);
    expect(kitMock.actions.createWorkflowDispatch.mock.calls[1]![0].inputs).toEqual({
      branch: 'mergecrew/x',
      commit: sha,
    });
    expect(warnings).toEqual([expect.stringContaining(CORRELATION_INPUT)]);
  });

  it('does not retry other dispatch errors', async () => {
    const err = Object.assign(new Error('Unexpected inputs provided: ["other"]'), { status: 422 });
    kitMock.actions.createWorkflowDispatch.mockRejectedValueOnce(err);
    await expect(
      provider.triggerDeploy(shaTarget, { ref: sha, branch: 'mergecrew/x', correlationId: 'cid' }),
    ).rejects.toThrow(/other/);
    expect(kitMock.actions.createWorkflowDispatch).toHaveBeenCalledTimes(1);
  });

  it('observe mode asks only for Actions read', async () => {
    kitMock.actions.listWorkflowRuns.mockResolvedValueOnce({
      data: {
        workflow_runs: [
          { id: 504, head_branch: 'mergecrew/x', created_at: new Date().toISOString() },
        ],
      },
    });
    await provider.triggerDeploy(
      makeTarget('github-actions', { ...shaTarget.config, triggerMode: 'observe' }),
      {
        ref: sha,
        branch: 'mergecrew/x',
        correlationId: 'cid',
      },
    );
    expect(authCalls).toEqual([
      expect.objectContaining({ permissions: { actions: 'read', metadata: 'read' } }),
    ]);
  });

  it('delegates token minting and the dispatch, reading Actions only', async () => {
    const mint = vi.fn(async () => 'ghs_delegated');
    const dispatchWorkflow = vi.fn(async () => ({ correlationInputSent: true }));
    const p = new GitHubActionsProvider({
      appId: 'api-minted',
      privateKey: '',
      mintInstallationToken: mint,
      dispatchWorkflow,
    });
    oneRecentRun(505, 'mergecrew/x');
    const handle = await p.triggerDeploy(shaTarget, {
      ref: sha,
      branch: 'mergecrew/x',
      correlationId: 'cid',
    });
    expect(handle.externalRunId).toBe('505');
    expect(dispatchWorkflow).toHaveBeenCalledWith({
      target: shaTarget,
      branch: 'mergecrew/x',
      sha,
      correlationId: 'cid',
    });
    expect(mint).toHaveBeenCalledWith({
      installationId: '12345',
      repositoryNames: ['web'],
      permissions: { actions: 'read', metadata: 'read' },
    });
    expect(kitMock.actions.createWorkflowDispatch).not.toHaveBeenCalled();
    expect(authCalls).toHaveLength(0);
  });

  it('dispatch() starts the workflow with an Actions-write token and nothing else', async () => {
    kitMock.actions.createWorkflowDispatch.mockResolvedValueOnce({ data: {} });
    await expect(
      provider.dispatch(shaTarget, { branch: 'mergecrew/x', sha, correlationId: 'cid' }),
    ).resolves.toEqual({
      correlationInputSent: true,
    });
    expect(authCalls).toEqual([
      expect.objectContaining({ permissions: { actions: 'write', metadata: 'read' } }),
    ]);
    expect(kitMock.actions.listWorkflowRuns).not.toHaveBeenCalled();
  });

  describe('workflow_output', () => {
    const woTarget = makeTarget('github-actions', {
      ...shaTarget.config,
      urlResolution: 'workflow_output',
    });

    it('reads the environment URL the deploy job recorded for the run commit', async () => {
      kitMock.actions.createWorkflowDispatch.mockResolvedValueOnce({ data: {} });
      oneRecentRun(506, 'mergecrew/x');
      const handle = await provider.triggerDeploy(woTarget, {
        ref: sha,
        branch: 'mergecrew/x',
        correlationId: 'cid',
      });
      expect(authCalls).toEqual([
        expect.objectContaining({
          permissions: { actions: 'write', metadata: 'read', deployments: 'read' },
        }),
      ]);

      finishedRun('success');
      kitMock.repos.listDeployments.mockResolvedValueOnce({ data: [{ id: 2 }, { id: 1 }] });
      kitMock.repos.listDeploymentStatuses
        .mockResolvedValueOnce({ data: [{ state: 'in_progress', environment_url: '' }] })
        .mockResolvedValueOnce({
          data: [{ state: 'success', environment_url: 'https://dev-42.example.com' }],
        });
      const s = await provider.getStatus(handle);
      expect(s).toMatchObject({ kind: 'success', url: 'https://dev-42.example.com' });
      expect(kitMock.repos.listDeployments).toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'acme', repo: 'web', sha }),
      );
    });

    it('warns and reports no URL when deployments cannot be read', async () => {
      kitMock.actions.createWorkflowDispatch.mockResolvedValueOnce({ data: {} });
      oneRecentRun(507, 'mergecrew/x');
      const warnings: string[] = [];
      const p = new GitHubActionsProvider({
        appId: '1',
        privateKey: 'TEST',
        onWarning: (m) => warnings.push(m),
      });
      const handle = await p.triggerDeploy(woTarget, {
        ref: sha,
        branch: 'mergecrew/x',
        correlationId: 'cid',
      });
      finishedRun('success');
      kitMock.repos.listDeployments.mockRejectedValueOnce(
        Object.assign(new Error('Resource not accessible'), { status: 403 }),
      );
      const s = await p.getStatus(handle);
      expect(s).toMatchObject({ kind: 'success', url: '' });
      expect(warnings).toEqual([expect.stringContaining('Deployments: Read')]);
    });
  });

  it('resolveUrlForRef fills ${branch} and ${sha} separately when both are known', async () => {
    await expect(
      provider.resolveUrlForRef(shaTarget, 'mergecrew/x', { branch: 'mergecrew/x', sha }),
    ).resolves.toBe(`https://mergecrew/x.preview.example.com/${sha}`);
    // A bare branch no longer doubles as the SHA.
    await expect(provider.resolveUrlForRef(shaTarget, 'feature-x')).resolves.toBe(
      'https://feature-x.preview.example.com/',
    );
  });
});
