import { describe, expect, it, vi } from 'vitest';
import type { DeployStatus } from '@mergecrew/adapters-deploy';
import {
  deployRowUpdate,
  devDeployWaitMs,
  followDeploy,
  selectDevDeployProvider,
  type SelectDevDeployOpts,
} from '../src/dev-deploy.js';
import type { StepCredentialClient } from '../src/step-credentials.js';

const ghTarget = {
  id: 'dt-1',
  adapterId: 'github-actions',
  config: {
    installationId: '777',
    repoFullName: 'acme/app',
    workflowFilename: 'deploy-dev.yml',
    inputsTemplate: {},
    urlResolution: 'pattern',
    urlPattern: 'https://${branch}.example.com',
  },
};

function opts(over: Partial<SelectDevDeployOpts> = {}) {
  const logger = { info: vi.fn(), warn: vi.fn() };
  return {
    logger,
    o: {
      target: ghTarget,
      trusted: false,
      ghCreds: null,
      connectedRepo: { installationId: '777', repoFullName: 'acme/app' },
      isInstallationBound: async () => true,
      authorizeInstallation: async () => {},
      env: {},
      logger,
      ...over,
    } as SelectDevDeployOpts,
  };
}

function client(over: Partial<StepCredentialClient> = {}): StepCredentialClient {
  return {
    secrets: async () => ({ llmProviders: {}, projectSecrets: {} }),
    mintInstallationToken: vi.fn(async () => {
      throw new Error('mint-called');
    }),
    dispatchDeployWorkflow: vi.fn(async () => {
      throw new Error('dispatch-called');
    }),
    ...over,
  };
}

describe('selectDevDeployProvider', () => {
  it('returns nothing, silently, when the project has no dev target', async () => {
    const { o, logger } = opts({ target: null });
    expect(await selectDevDeployProvider(o)).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('builds external-ci for any org', async () => {
    const { o } = opts({ target: { id: 'dt', adapterId: 'external-ci', config: {} } });
    expect((await selectDevDeployProvider(o))?.id).toBe('external-ci');
  });

  it('uses the App key when the runner has it', async () => {
    const { o } = opts({ ghCreds: { appId: '1', privateKey: 'pem' } });
    expect((await selectDevDeployProvider(o))?.id).toBe('github-actions');
  });

  it('without the App key, dispatches through the API and mints read-only Actions tokens', async () => {
    const c = client();
    const { o } = opts({ credentialClient: c });
    const deploy = await selectDevDeployProvider(o);
    expect(deploy?.id).toBe('github-actions');

    const sha = 'c'.repeat(40);
    await expect(
      deploy!.triggerDeploy(
        { id: 'dt-1', kind: 'dev', adapterId: 'github-actions', config: ghTarget.config },
        { ref: sha, branch: 'mergecrew/x', correlationId: 'cid' },
      ),
    ).rejects.toThrow('dispatch-called');
    expect(c.dispatchDeployWorkflow).toHaveBeenCalledWith({
      branch: 'mergecrew/x',
      sha,
      correlationId: 'cid',
    });

    await expect(
      deploy!.triggerDeploy(
        {
          id: 'dt-1',
          kind: 'dev',
          adapterId: 'github-actions',
          config: { ...ghTarget.config, triggerMode: 'observe' },
        },
        { ref: sha, branch: 'mergecrew/x', correlationId: 'cid' },
      ),
    ).rejects.toThrow('mint-called');
    expect(c.mintInstallationToken).toHaveBeenCalledWith({
      installationId: '777',
      repositoryNames: ['app'],
      permissions: { actions: 'read', metadata: 'read' },
    });
  });

  it.each([
    [
      'the installation is not bound',
      { isInstallationBound: async () => false, credentialClient: client() },
      /not bound to this org/,
    ],
    [
      'there is neither an App key nor a step credential',
      {},
      /neither the GitHub App key nor a step credential/,
    ],
    [
      'the workflow lives in another repo',
      {
        credentialClient: client(),
        connectedRepo: { installationId: '777', repoFullName: 'acme/other' },
      },
      /another repository than the connected one/,
    ],
  ])('skips github-actions and says why when %s', async (_label, over, msg) => {
    const { o, logger } = opts(over as Partial<SelectDevDeployOpts>);
    expect(await selectDevDeployProvider(o)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ deployTargetId: 'dt-1', adapterId: 'github-actions' }),
      expect.stringMatching(msg),
    );
  });

  it.each([
    ['fly', true, /runs do not support this adapter/],
    ['railway', true, /runs do not support this adapter/],
    ['vercel', true, /VERCEL_TOKEN is not set/],
    ['vercel', false, /not trusted/],
  ])('skips %s (trusted=%s) with a log line', async (adapterId, trusted, msg) => {
    const { o, logger } = opts({ target: { id: 'dt', adapterId, config: {} }, trusted });
    expect(await selectDevDeployProvider(o)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(msg));
  });

  it('builds operator-credential adapters for trusted orgs with their token set', async () => {
    const { o } = opts({
      target: { id: 'dt', adapterId: 'vercel', config: {} },
      trusted: true,
      env: { VERCEL_TOKEN: 't' },
    });
    expect((await selectDevDeployProvider(o))?.id).toBe('vercel');
  });
});

describe('followDeploy', () => {
  const handle = { externalRunId: '1', targetId: 't', correlationId: 'c' };

  it('polls until the deploy finishes', async () => {
    const statuses: DeployStatus[] = [
      { kind: 'queued' },
      { kind: 'in_progress' },
      { kind: 'success', url: 'https://x', finishedAt: '2026-01-01T00:00:00Z' },
    ];
    const getStatus = vi.fn(async () => statuses.shift()!);
    const sleep = vi.fn(async () => {});
    const s = await followDeploy({ getStatus }, handle, { timeoutMs: 60_000, sleep });
    expect(s).toMatchObject({ kind: 'success', url: 'https://x' });
    expect(getStatus).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('stops at the deadline with the last status, and checks once with no wait', async () => {
    let t = 0;
    const getStatus = vi.fn(async (): Promise<DeployStatus> => ({ kind: 'in_progress' }));
    const s = await followDeploy({ getStatus }, handle, {
      timeoutMs: 10_000,
      pollMs: 4_000,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(s.kind).toBe('in_progress');
    expect(t).toBe(10_000);

    const once = vi.fn(
      async (): Promise<DeployStatus> => ({
        kind: 'success',
        url: '',
        finishedAt: '2026-01-01T00:00:00Z',
      }),
    );
    await followDeploy({ getStatus: once }, handle, { timeoutMs: 0 });
    expect(once).toHaveBeenCalledTimes(1);
  });

  it('keeps polling through status errors', async () => {
    const getStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({
        kind: 'failed',
        reason: 'failure',
        finishedAt: '2026-01-01T00:00:00Z',
      });
    const onError = vi.fn();
    const s = await followDeploy({ getStatus }, handle, {
      timeoutMs: 60_000,
      sleep: async () => {},
      onError,
    });
    expect(s.kind).toBe('failed');
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe('deployRowUpdate', () => {
  it('maps statuses onto Deploy row fields, keeping the resolved URL when the adapter has none', () => {
    expect(
      deployRowUpdate(
        { kind: 'success', url: '', finishedAt: '2026-01-01T00:00:00Z' },
        'https://p',
      ),
    ).toEqual({
      status: 'success',
      url: 'https://p',
      finishedAt: new Date('2026-01-01T00:00:00Z'),
    });
    expect(
      deployRowUpdate(
        { kind: 'success', url: 'https://env', finishedAt: '2026-01-01T00:00:00Z' },
        null,
      ).url,
    ).toBe('https://env');
    expect(
      deployRowUpdate({ kind: 'failed', reason: 'x', finishedAt: '2026-01-01T00:00:00Z' }, null)
        .status,
    ).toBe('failed');
    const at = new Date('2026-02-02T00:00:00Z');
    expect(deployRowUpdate({ kind: 'cancelled' }, null, at)).toEqual({
      status: 'cancelled',
      url: null,
      finishedAt: at,
    });
    expect(deployRowUpdate({ kind: 'in_progress' }, 'https://p')).toEqual({
      status: 'in_progress',
      url: 'https://p',
    });
  });
});

describe('devDeployWaitMs', () => {
  it('defaults to ten minutes and accepts 0 or a positive override', () => {
    expect(devDeployWaitMs({})).toBe(600_000);
    expect(devDeployWaitMs({ MERGECREW_DEV_DEPLOY_WAIT_MS: '0' })).toBe(0);
    expect(devDeployWaitMs({ MERGECREW_DEV_DEPLOY_WAIT_MS: '30000' })).toBe(30_000);
    expect(devDeployWaitMs({ MERGECREW_DEV_DEPLOY_WAIT_MS: 'nope' })).toBe(600_000);
  });
});
