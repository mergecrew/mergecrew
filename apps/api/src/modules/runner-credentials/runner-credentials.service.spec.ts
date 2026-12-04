import { signStepCredential } from '@mergecrew/db';
import { RunnerCredentialsService } from './runner-credentials.service.js';

const KEY = 'k'.repeat(40);
const ORG = '00000000-0000-0000-0000-0000000000a1';
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const PROJECT = '00000000-0000-0000-0000-0000000000c3';
const STEP = '00000000-0000-0000-0000-0000000000d4';

const mintSpy = jest.fn(async (..._args: unknown[]) => 'ghs_scoped');
const githubApp = {
  current: { appId: '1', privateKey: 'pem' } as { appId: string; privateKey: string } | null,
};
jest.mock('@mergecrew/adapters-vcs', () => ({ getGitHubAppCredentials: () => githubApp.current }));
jest.mock('../../common/github-providers', () => ({
  githubProviderForOrg: () => ({ getInstallationToken: (...args: unknown[]) => mintSpy(...args) }),
}));
const dispatchSpy = jest.fn(async (..._args: unknown[]) => ({ correlationInputSent: true }));
const actionsProviderOrgs: string[] = [];
jest.mock('../../common/github-actions-provider', () => ({
  githubActionsProviderForOrg: (_prisma: unknown, org: string) => {
    actionsProviderOrgs.push(org);
    return { dispatch: (...args: unknown[]) => dispatchSpy(...args) };
  },
}));

const ACTIONS_DEV_TARGET = {
  id: 'dt-1',
  adapterId: 'github-actions',
  config: {
    installationId: '777',
    repoFullName: 'acme/app',
    workflowFilename: 'deploy-dev.yml',
    inputsTemplate: { branch: '${ref.branch}' },
    urlResolution: 'pattern',
  },
};

/** The step's current dispatch generation in these tests. */
const GEN = 2;

function bearer(
  claims: Partial<{
    stepId: string;
    organizationId: string;
    projectId: string;
    generation: number;
    expiresAt: number;
  }> = {},
) {
  return `Bearer ${signStepCredential(
    {
      stepId: STEP,
      organizationId: ORG,
      projectId: PROJECT,
      generation: GEN,
      expiresAt: Date.now() + 60_000,
      ...claims,
    },
    Buffer.from(KEY),
  )}`;
}

function stepRow(overrides: Record<string, unknown> = {}, runStatus = 'running') {
  return {
    organizationId: ORG,
    status: 'running',
    credentialGeneration: GEN,
    workflowRun: { dailyRun: { projectId: PROJECT, status: runStatus } },
    ...overrides,
  };
}

function makeService(opts: { step?: any; repo?: any; devTarget?: any; changeset?: any } = {}) {
  const step = opts.step === undefined ? stepRow() : opts.step;
  const repo =
    opts.repo === undefined
      ? { installationId: '777', repoId: '1234', repoFullName: 'acme/app', vcsProvider: 'github' }
      : opts.repo;
  const devTarget = opts.devTarget === undefined ? null : opts.devTarget;
  const changeset = opts.changeset === undefined ? { id: 'cs-1' } : opts.changeset;
  const tx = {
    agentStep: { findUnique: jest.fn(async () => step) },
    connectedRepo: { findFirst: jest.fn(async () => repo) },
    deployTarget: { findFirst: jest.fn(async () => devTarget) },
    changeset: { findFirst: jest.fn(async () => changeset) },
    llmProvider: {
      findMany: jest.fn(async () => [
        { id: 'p1', credentialCiphertext: Buffer.from('enc:sk-1') },
        { id: 'p2', credentialCiphertext: null },
      ]),
    },
    projectSecret: {
      findMany: jest.fn(async () => [
        { name: 'TRACKER_TOKEN', ciphertext: Buffer.from('enc:lin') },
      ]),
    },
    runnerProfile: {
      findUnique: jest.fn(async () => ({
        kind: 'github_actions',
        githubTokenCiphertext: Buffer.from('enc:ghp'),
      })),
    },
  };
  const prisma = { withTenant: jest.fn(async (_org: string, fn: any) => fn(tx)) };
  const crypto = { decrypt: (b: Uint8Array) => Buffer.from(b).toString().replace(/^enc:/, '') };
  const logger = { info: jest.fn(), warn: jest.fn() };
  return {
    svc: new RunnerCredentialsService(prisma as any, crypto as any, logger as any),
    prisma,
    tx,
    logger,
  };
}

describe('RunnerCredentialsService', () => {
  const prevEnv = { ...process.env };
  beforeEach(() => {
    process.env.MERGECREW_STEP_CREDENTIAL_KEY = KEY;
    githubApp.current = { appId: '1', privateKey: 'pem' };
    mintSpy.mockClear();
    dispatchSpy.mockClear();
    actionsProviderOrgs.length = 0;
  });
  afterEach(() => {
    process.env = { ...prevEnv };
  });

  describe('authorize', () => {
    it('accepts the step credential for its own pending / running step', async () => {
      const { svc, prisma } = makeService();
      await expect(svc.authorize(bearer(), STEP)).resolves.toMatchObject({
        stepId: STEP,
        organizationId: ORG,
      });
      expect(prisma.withTenant).toHaveBeenCalledWith(ORG, expect.any(Function));
    });

    it.each([
      ['no header', undefined],
      ['an agent token', 'Bearer mca_org_ABC'],
      ['a forged signature', bearer().slice(0, -4) + 'AAAA'],
      ['an expired credential', bearer({ expiresAt: Date.now() - 1 })],
      ['another step', bearer({ stepId: '00000000-0000-0000-0000-0000000000ff' })],
    ])('refuses %s', async (_label, header) => {
      const { svc } = makeService();
      await expect(svc.authorize(header as string | undefined, STEP)).rejects.toMatchObject({
        status: 401,
      });
    });

    it('refuses when the step is not in the claimed org or project', async () => {
      await expect(makeService({ step: null }).svc.authorize(bearer(), STEP)).rejects.toMatchObject(
        { status: 401 },
      );
      await expect(
        makeService({ step: stepRow({ organizationId: OTHER_ORG }) }).svc.authorize(bearer(), STEP),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        makeService({
          step: stepRow({ workflowRun: { dailyRun: { projectId: 'x', status: 'running' } } }),
        }).svc.authorize(bearer(), STEP),
      ).rejects.toMatchObject({ status: 401 });
    });

    it.each(['done', 'completed', 'failed', 'cancelled'])(
      'refuses as soon as the step is %s',
      async (status) => {
        const { svc } = makeService({ step: stepRow({ status }) });
        await expect(svc.authorize(bearer(), STEP)).rejects.toMatchObject({
          status: 403,
          response: { code: 'STEP_NOT_ACTIVE' },
        });
      },
    );

    it.each(['done', 'failed', 'cancelled'])(
      'refuses as soon as the step’s run is %s, even while the step still reads running',
      async (runStatus) => {
        const { svc } = makeService({ step: stepRow({}, runStatus) });
        await expect(svc.authorize(bearer(), STEP)).rejects.toMatchObject({
          status: 403,
          response: { code: 'STEP_NOT_ACTIVE' },
        });
      },
    );

    it('accepts a pending step and a paused run', async () => {
      await expect(
        makeService({ step: stepRow({ status: 'pending' }, 'paused_gate') }).svc.authorize(
          bearer(),
          STEP,
        ),
      ).resolves.toMatchObject({ stepId: STEP, generation: GEN });
    });

    it('refuses a credential from an earlier dispatch of the step', async () => {
      const { svc } = makeService({ step: stepRow({ credentialGeneration: GEN + 1 }) });
      await expect(svc.authorize(bearer(), STEP)).rejects.toMatchObject({
        status: 401,
        response: { code: 'STEP_CREDENTIAL_SUPERSEDED' },
      });
      // Nor one claiming a generation the step never had.
      await expect(
        makeService().svc.authorize(bearer({ generation: GEN + 5 }), STEP),
      ).rejects.toMatchObject({ status: 401 });
    });

    it('refuses an expiry beyond the step lifetime bound', async () => {
      const { svc } = makeService();
      await expect(
        svc.authorize(bearer({ expiresAt: Date.now() + 24 * 60 * 60 * 1000 }), STEP),
      ).rejects.toMatchObject({ status: 401 });
    });

    it('is unavailable without the signing key', async () => {
      delete process.env.MERGECREW_STEP_CREDENTIAL_KEY;
      const { svc } = makeService();
      await expect(svc.authorize(bearer(), STEP)).rejects.toMatchObject({ status: 503 });
    });
  });

  it('returns the step’s decrypted secrets and logs what was issued, not the values', async () => {
    const { svc, logger } = makeService();
    const claims = await svc.authorize(bearer(), STEP);
    const out = await svc.stepSecrets(claims);
    expect(out).toEqual({
      llmProviders: { p1: 'sk-1' },
      projectSecrets: { TRACKER_TOKEN: 'lin' },
      githubActionsToken: 'ghp',
    });
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).not.toContain('sk-1');
    expect(logged).not.toContain('ghp');
  });

  describe('installationToken', () => {
    const claims = {
      stepId: STEP,
      organizationId: ORG,
      projectId: PROJECT,
      generation: GEN,
      expiresAt: Date.now() + 60_000,
    };

    it('mints for the connected repository with explicit permissions', async () => {
      const { svc } = makeService();
      await expect(
        svc.installationToken(claims, {
          installationId: '777',
          repositoryIds: [1234],
          permissions: { contents: 'write', pull_requests: 'write' },
        }),
      ).resolves.toEqual({ token: 'ghs_scoped' });
      expect(mintSpy).toHaveBeenCalledWith('777', {
        repoId: '1234',
        permissions: { contents: 'write', pull_requests: 'write' },
      });
      await svc.installationToken(claims, {
        installationId: '777',
        repositoryNames: ['App'],
        permissions: { issues: 'write' },
      });
      expect(mintSpy).toHaveBeenLastCalledWith('777', {
        repoFullName: 'acme/app',
        permissions: { issues: 'write' },
      });
    });

    it.each([
      [
        'another installation',
        { installationId: '999', repositoryIds: [1234], permissions: { contents: 'read' } },
        'REPO_NOT_CONNECTED',
      ],
      [
        'another repository',
        { installationId: '777', repositoryIds: [5], permissions: { contents: 'read' } },
        'REPO_SCOPE_REQUIRED',
      ],
      [
        'no repository scope',
        { installationId: '777', permissions: { contents: 'read' } },
        'REPO_SCOPE_REQUIRED',
      ],
      ['no permissions', { installationId: '777', repositoryIds: [1234] }, 'PERMISSIONS_REQUIRED'],
      [
        'workflows permission',
        { installationId: '777', repositoryIds: [1234], permissions: { workflows: 'write' } },
        'PERMISSION_NOT_ALLOWED',
      ],
      [
        'actions permission',
        { installationId: '777', repositoryIds: [1234], permissions: { actions: 'write' } },
        'PERMISSION_NOT_ALLOWED',
      ],
      [
        'actions read',
        { installationId: '777', repositoryIds: [1234], permissions: { actions: 'read' } },
        'PERMISSION_NOT_ALLOWED',
      ],
      [
        'administration',
        { installationId: '777', repositoryIds: [1234], permissions: { administration: 'read' } },
        'PERMISSION_NOT_ALLOWED',
      ],
      [
        'a bad level',
        { installationId: '777', repositoryIds: [1234], permissions: { contents: 'admin' } },
        'PERMISSION_NOT_ALLOWED',
      ],
    ])('refuses %s', async (_label, input, code) => {
      const { svc } = makeService();
      await expect(svc.installationToken(claims, input as any)).rejects.toMatchObject({
        response: { code },
      });
      expect(mintSpy).not.toHaveBeenCalled();
    });

    it('is unavailable when the API has no GitHub App', async () => {
      githubApp.current = null;
      const { svc } = makeService();
      await expect(
        svc.installationToken(claims, {
          installationId: '777',
          repositoryIds: [1234],
          permissions: { contents: 'read' },
        }),
      ).rejects.toMatchObject({ status: 503 });
    });

    it('refuses when the project has no connected GitHub repository', async () => {
      const { svc } = makeService({ repo: null });
      await expect(
        svc.installationToken(claims, {
          installationId: '777',
          repositoryIds: [1234],
          permissions: { contents: 'read' },
        }),
      ).rejects.toMatchObject({ response: { code: 'REPO_NOT_CONNECTED' } });
    });

    it('adds Actions and Deployments read when the dev target is GitHub Actions on the connected repo', async () => {
      const { svc } = makeService({ devTarget: ACTIONS_DEV_TARGET });
      await expect(
        svc.installationToken(claims, {
          installationId: '777',
          repositoryNames: ['app'],
          permissions: { actions: 'read', deployments: 'read', metadata: 'read' },
        }),
      ).resolves.toEqual({ token: 'ghs_scoped' });
      expect(mintSpy).toHaveBeenCalledWith('777', {
        repoFullName: 'acme/app',
        permissions: { actions: 'read', deployments: 'read', metadata: 'read' },
      });
    });

    it.each([
      ['Actions write', ACTIONS_DEV_TARGET, { actions: 'write' }],
      ['Deployments write', ACTIONS_DEV_TARGET, { deployments: 'write' }],
      ['another adapter', { ...ACTIONS_DEV_TARGET, adapterId: 'external-ci' }, { actions: 'read' }],
      [
        'a target on another repo',
        {
          ...ACTIONS_DEV_TARGET,
          config: { ...ACTIONS_DEV_TARGET.config, repoFullName: 'acme/infra' },
        },
        { actions: 'read' },
      ],
      [
        'a target on another installation',
        { ...ACTIONS_DEV_TARGET, config: { ...ACTIONS_DEV_TARGET.config, installationId: '888' } },
        { actions: 'read' },
      ],
    ])('still refuses Actions access with %s', async (_label, devTarget, permissions) => {
      const { svc } = makeService({ devTarget });
      await expect(
        svc.installationToken(claims, {
          installationId: '777',
          repositoryIds: [1234],
          permissions,
        }),
      ).rejects.toMatchObject({ response: { code: 'PERMISSION_NOT_ALLOWED' } });
      expect(mintSpy).not.toHaveBeenCalled();
    });
  });

  describe('deployDispatch', () => {
    const claims = {
      stepId: STEP,
      organizationId: ORG,
      projectId: PROJECT,
      generation: GEN,
      expiresAt: Date.now() + 60_000,
    };
    const input = { branch: 'mergecrew/fix-1', sha: 'a'.repeat(40), correlationId: 'cs-1-123' };

    it('dispatches the stored dev target for a changeset branch, bound to the step’s org', async () => {
      const { svc, tx, logger } = makeService({ devTarget: ACTIONS_DEV_TARGET });
      await expect(svc.deployDispatch(claims, input)).resolves.toEqual({
        correlationInputSent: true,
      });
      expect(actionsProviderOrgs).toEqual([ORG]);
      expect(dispatchSpy).toHaveBeenCalledWith(
        {
          id: 'dt-1',
          kind: 'dev',
          adapterId: 'github-actions',
          config: ACTIONS_DEV_TARGET.config,
        },
        input,
      );
      expect(tx.changeset.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { projectId: PROJECT, branch: 'mergecrew/fix-1', prNumber: { not: null } },
        }),
      );
      expect(logger.info).toHaveBeenCalledWith(
        'runner deploy dispatched',
        expect.objectContaining({ event: 'runner.deploy_dispatched', deployTargetId: 'dt-1' }),
      );
    });

    it.each([
      ['no dev target', { devTarget: null }, 'DEPLOY_TARGET_NOT_DISPATCHABLE'],
      [
        'an observe-mode target',
        {
          devTarget: {
            ...ACTIONS_DEV_TARGET,
            config: { ...ACTIONS_DEV_TARGET.config, triggerMode: 'observe' },
          },
        },
        'DEPLOY_TARGET_NOT_DISPATCHABLE',
      ],
      [
        'a target on another repo',
        {
          devTarget: {
            ...ACTIONS_DEV_TARGET,
            config: { ...ACTIONS_DEV_TARGET.config, repoFullName: 'acme/infra' },
          },
        },
        'DEPLOY_TARGET_NOT_DISPATCHABLE',
      ],
      [
        'a branch that is not a changeset with a PR',
        { devTarget: ACTIONS_DEV_TARGET, changeset: null },
        'BRANCH_NOT_A_CHANGESET',
      ],
      ['no connected repo', { devTarget: ACTIONS_DEV_TARGET, repo: null }, 'REPO_NOT_CONNECTED'],
    ])('refuses %s', async (_label, opts, code) => {
      const { svc } = makeService(opts as any);
      await expect(svc.deployDispatch(claims, input)).rejects.toMatchObject({
        response: { code },
      });
      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('is unavailable when the API has no GitHub App', async () => {
      githubApp.current = null;
      const { svc } = makeService({ devTarget: ACTIONS_DEV_TARGET });
      await expect(svc.deployDispatch(claims, input)).rejects.toMatchObject({ status: 503 });
    });
  });
});
