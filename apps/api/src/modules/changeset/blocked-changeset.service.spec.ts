jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn((r: { defaultBranch: string }) => r.defaultBranch),
}));
// A small stand-in for the real splitter (tested in adapters-vcs): one file per `+++ b/` line.
jest.mock('@mergecrew/adapters-vcs', () => ({
  getGitHubAppCredentials: jest.fn(() => ({ appId: '1', privateKey: 'k' })),
  splitGitPatch: jest.fn((patch: string) =>
    [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => ({
      path: m[1],
      oldPath: null,
      status: 'modified',
      additions: 1,
      deletions: 0,
      hunks: [],
      binary: false,
    })),
  ),
}));
const scan = jest.fn(async (_o: unknown): Promise<{ kind: string; location: string }[]> => []);
jest.mock('@mergecrew/skills', () => ({ scanChangesetBeforePush: (o: unknown) => scan(o) }));
const reader = { get: jest.fn() };
jest.mock('@mergecrew/transcript-store', () => ({ transcriptReaderFromEnv: () => reader }));
const gh = {
  pushPatchAsBranch: jest.fn(
    async (_repo: unknown, opts: { beforePush?: (d: string) => Promise<void> }) => {
      await opts.beforePush?.('/tmp/ws');
      return { sha: 'abc', alreadyOnRemote: false };
    },
  ),
  findOpenPullRequestForBranch: jest.fn(
    async (): Promise<{ number: number; url: string; branch: string; state: 'open' } | null> =>
      null,
  ),
  openPullRequest: jest.fn(async () => ({
    number: 42,
    url: 'https://github.com/acme/web/pull/42',
    branch: 'x',
    state: 'open',
  })),
};
jest.mock('../../common/github-providers', () => ({ githubProviderForOrg: jest.fn(() => gh) }));

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@mergecrew/domain';
import { BlockedChangesetService, patchFilename } from './blocked-changeset.service';
import { publicBlockedReason } from './blocked-changeset';
import type { EventlogService } from '../../common/eventlog.service';
import type { TenantContext } from '../../common/tenant-context.service';
import { ORG_A, USER_A, fakePrisma, fakeTenant, matches } from '../../../test/helpers';

const PATCH_URL = 's3://bucket/runs/run-1/changesets/cs-1.patch.json';
const PATCH = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1 +1 @@',
  '-a',
  '+b',
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1 +1 @@',
  '-a',
  '+b',
  '',
].join('\n');

function setup(
  opts: {
    role?: TenantContext['role'];
    status?: string;
    patchUrl?: string | null;
    droppedAt?: Date | null;
    tasks?: Record<string, any>[];
    runStatus?: string;
    pendingApproval?: { id: string } | null;
  } = {},
) {
  const row: Record<string, any> = {
    id: 'cs-1',
    organizationId: ORG_A,
    projectId: 'p-1',
    dailyRunId: 'run-1',
    workflowRunId: 'wr-1',
    title: 'ci: cache deps',
    whyParagraph: 'Speeds up CI.',
    branch: 'mergecrew/run-1-cache',
    status: opts.status ?? 'blocked',
    prNumber: null,
    prUrl: null,
    droppedAt: opts.droppedAt ?? null,
    blockedReason: {
      kind: 'blast_radius',
      filesChanged: 2,
      linesChanged: 4,
      deniedHits: [{ path: '.github/workflows/ci.yml', glob: '.github/workflows/**' }],
      ...(opts.patchUrl === null ? {} : { patchUrl: opts.patchUrl ?? PATCH_URL }),
    },
    project: { slug: 'web', organizationId: ORG_A, deletedAt: null },
  };
  const tasks: Record<string, any>[] = opts.tasks ?? [];
  const tx = {
    changeset: {
      findFirst: jest.fn(async ({ where }: any) => (matches(row, where) ? row : null)),
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    dailyRun: { findFirst: jest.fn(async () => ({ status: opts.runStatus ?? 'done' })) },
    workflowRun: { findFirst: jest.fn(async () => ({ id: 'wr-1' })) },
    connectedRepo: {
      findUnique: jest.fn(async () => ({
        installationId: 'inst-1',
        repoId: null,
        repoFullName: 'acme/web',
        defaultBranch: 'main',
        vcsProvider: 'github',
        disabledAt: null,
      })),
    },
    intentInboxItem: {
      findFirst: jest.fn(async ({ where }: any) => tasks.find((t) => matches(t, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) => {
        const w = { ...where };
        if (typeof w.sourceKey === 'object' && w.sourceKey?.startsWith) {
          const p = w.sourceKey.startsWith;
          delete w.sourceKey;
          return tasks.filter((t) => matches(t, w) && String(t.sourceKey ?? '').startsWith(p));
        }
        return tasks.filter((t) => matches(t, w));
      }),
      create: jest.fn(async ({ data }: any) => {
        const t = {
          id: `task-${tasks.length + 1}`,
          status: 'queued',
          createdAt: new Date(),
          ...data,
        };
        tasks.push(t);
        return t;
      }),
    },
    approvalRequest: {
      findFirst: jest.fn(async (): Promise<{ id: string } | null> => opts.pendingApproval ?? null),
      create: jest.fn(async ({ data }: any) => ({ id: 'ar-1', ...data })),
    },
    auditLogEntry: { create: jest.fn(async ({ data }: any) => data) },
  };
  const emit = jest.fn(async () => ({}));
  const svc = new BlockedChangesetService(
    fakePrisma(tx),
    fakeTenant({ organizationId: ORG_A, role: opts.role ?? 'admin' }),
    { eventlog: { emit } } as unknown as EventlogService,
  );
  return { svc, tx, row, emit, tasks };
}

const issueTask = (over: Record<string, any> = {}) => ({
  id: 'task-0',
  organizationId: ORG_A,
  projectId: 'p-1',
  pickedUpRunId: 'run-1',
  status: 'picked_up',
  body: 'Cache deps in CI\n\nFrom GitHub issue #7',
  sourceKey: 'github:issue:acme/web#7',
  contextPaths: [],
  issueUrl: 'https://github.com/acme/web/issues/7',
  issueNumber: 7,
  queueRank: null,
  cancelReason: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  pickedUpRun: { status: 'done' },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  reader.get.mockResolvedValue({
    changesetId: 'cs-1',
    branch: 'mergecrew/run-1-cache',
    patch: PATCH,
  });
  scan.mockResolvedValue([]);
});

describe('BlockedChangesetService RBAC', () => {
  it.each(['operator', 'viewer'] as const)('refuses %s for every action', async (role) => {
    const { svc, tx } = setup({ role });
    for (const call of [
      () => svc.patch('cs-1', 'web'),
      () => svc.openPr('cs-1', 'web'),
      () => svc.runAgain('cs-1', 'web'),
      () => svc.dismiss('cs-1', 'web'),
      () => svc.downloadPatch('cs-1', 'web'),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect(tx.changeset.findFirst).not.toHaveBeenCalled();
    expect(gh.pushPatchAsBranch).not.toHaveBeenCalled();
  });

  it('allows the owner', async () => {
    const { svc } = setup({ role: 'owner' });
    await expect(svc.dismiss('cs-1', 'web')).resolves.toMatchObject({ ok: true });
  });

  it('is scoped to the URL project and only acts on blocked changesets', async () => {
    await expect(setup().svc.patch('cs-1', 'other')).rejects.toBeInstanceOf(NotFoundError);
    await expect(setup({ status: 'pr_open' }).svc.dismiss('cs-1', 'web')).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe('patch', () => {
  it('returns the kept patch with the denied glob each path hit', async () => {
    const { svc } = setup();
    const v = await svc.patch('cs-1', 'web');
    expect(reader.get).toHaveBeenCalledWith(PATCH_URL, expect.any(Object));
    expect(v.kept).toBe(true);
    expect(v.patch).toBe(PATCH);
    expect(v.files.map((f) => [f.path, f.deniedGlob, f.secret])).toEqual([
      ['.github/workflows/ci.yml', '.github/workflows/**', false],
      ['src/a.ts', null, false],
    ]);
    expect(v.openPrBlockedReason).toBeNull();
  });

  it('says the diff was not kept for an older block', async () => {
    const { svc } = setup({ patchUrl: null });
    const v = await svc.patch('cs-1', 'web');
    expect(v).toMatchObject({ kept: false, missingReason: 'not_kept', files: [] });
    expect(v.openPrBlockedReason).toMatch(/wasn't saved/);
    expect(reader.get).not.toHaveBeenCalled();
  });

  it('ignores a stored object that belongs to another changeset', async () => {
    reader.get.mockResolvedValue({ changesetId: 'cs-other', patch: PATCH });
    const v = await setup().svc.patch('cs-1', 'web');
    expect(v).toMatchObject({ kept: false, missingReason: 'unavailable' });
  });

  it('flags secret files and does not offer the PR', async () => {
    reader.get.mockResolvedValue({ changesetId: 'cs-1', patch: '+++ b/config/.env\n' });
    const v = await setup().svc.patch('cs-1', 'web');
    expect(v.files[0]).toMatchObject({ path: 'config/.env', secret: true });
    expect(v.openPrBlockedReason).toMatch(/secret files/);
  });
});

describe('openPr', () => {
  it('pushes the patch, opens a held draft PR, and records who did it', async () => {
    const { svc, tx, row, emit } = setup({ tasks: [issueTask()] });
    const r = await svc.openPr('cs-1', 'web');
    expect(r).toEqual({
      ok: true,
      prNumber: 42,
      prUrl: 'https://github.com/acme/web/pull/42',
      approvalRequestId: 'ar-1',
    });

    expect(gh.pushPatchAsBranch).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullName: 'acme/web' }),
      expect.objectContaining({
        baseBranch: 'main',
        branch: 'mergecrew/run-1-cache',
        patch: PATCH,
      }),
    );
    // Same outbound scan as the runner, on the committed workspace.
    expect(scan).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: '/tmp/ws',
        branch: 'mergecrew/run-1-cache',
        baseBranch: 'main',
        title: 'ci: cache deps',
      }),
    );
    const prOpts = (
      gh.openPullRequest.mock.calls[0] as unknown as [unknown, { draft: boolean; body: string }]
    )[1];
    expect(prOpts.draft).toBe(true);
    expect(prOpts.body).toMatch(/Opened by a person from a blocked change/);
    expect(prOpts.body).toMatch(
      /`\.github\/workflows\/ci\.yml` \(matched `\.github\/workflows\/\*\*`\)/,
    );
    expect(prOpts.body).toMatch(/Closes #7/);

    expect(tx.approvalRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        changesetId: 'cs-1',
        workflowRunId: 'wr-1',
        reason: 'blast_radius',
        requiredRole: 'admin',
        details: expect.objectContaining({
          openedAnyway: true,
          openedByUserId: USER_A,
          prNumber: 42,
        }),
      }),
    });
    expect(row).toMatchObject({
      status: 'pr_open',
      prNumber: 42,
      prUrl: 'https://github.com/acme/web/pull/42',
    });
    expect(row.blockedReason).toMatchObject({
      kind: 'blast_radius',
      patchUrl: PATCH_URL,
      openedAnyway: { byUserId: USER_A },
    });
    expect(tx.auditLogEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actorUserId: USER_A, action: 'changeset.blocked_pr_opened' }),
    });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CHANGESET_OPENED',
        actor: { kind: 'user', id: USER_A },
        payload: expect.objectContaining({ prNumber: 42, source: 'blocked_override' }),
      }),
    );
  });

  it('refuses when no patch was kept, and touches nothing', async () => {
    const { svc, tx } = setup({ patchUrl: null });
    await expect(svc.openPr('cs-1', 'web')).rejects.toThrow(/wasn't saved/);
    expect(gh.pushPatchAsBranch).not.toHaveBeenCalled();
    expect(tx.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('never pushes secret files', async () => {
    reader.get.mockResolvedValue({ changesetId: 'cs-1', patch: '+++ b/deploy/key.pem\n' });
    const { svc } = setup();
    await expect(svc.openPr('cs-1', 'web')).rejects.toThrow(/secret files/);
    expect(gh.pushPatchAsBranch).not.toHaveBeenCalled();
  });

  it('stops when the outbound scan finds a credential: no PR, still blocked', async () => {
    scan.mockResolvedValue([{ kind: 'github_token', location: 'diff' }]);
    const { svc, row, tx } = setup();
    await expect(svc.openPr('cs-1', 'web')).rejects.toThrow(/outbound secret scan/);
    expect(gh.openPullRequest).not.toHaveBeenCalled();
    expect(tx.approvalRequest.create).not.toHaveBeenCalled();
    expect(row.status).toBe('blocked');
  });

  it('explains a patch that no longer applies', async () => {
    gh.pushPatchAsBranch.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { name: 'PatchApplyError' }),
    );
    await expect(setup().svc.openPr('cs-1', 'web')).rejects.toThrow(
      /no longer applies cleanly on main/,
    );
  });

  it('waits for a run that is still going, and refuses a dismissed changeset', async () => {
    await expect(setup({ runStatus: 'running' }).svc.openPr('cs-1', 'web')).rejects.toBeInstanceOf(
      ConflictError,
    );
    await expect(setup({ droppedAt: new Date() }).svc.openPr('cs-1', 'web')).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(gh.pushPatchAsBranch).not.toHaveBeenCalled();
  });
});

describe('openPr resumes a half-finished attempt', () => {
  it('opens the PR when an earlier attempt pushed the branch but recorded nothing', async () => {
    gh.pushPatchAsBranch.mockResolvedValueOnce({ sha: 'abc', alreadyOnRemote: true });
    const { svc, row, tx } = setup();
    const r = await svc.openPr('cs-1', 'web');
    expect(r).toMatchObject({ ok: true, prNumber: 42, approvalRequestId: 'ar-1' });
    expect(gh.openPullRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ head: 'mergecrew/run-1-cache', draft: true }),
    );
    expect(tx.approvalRequest.create).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ status: 'pr_open', prNumber: 42 });
  });

  it('reuses a PR and approval an earlier attempt already made', async () => {
    gh.pushPatchAsBranch.mockResolvedValueOnce({ sha: 'abc', alreadyOnRemote: true });
    gh.findOpenPullRequestForBranch.mockResolvedValueOnce({
      number: 41,
      url: 'https://github.com/acme/web/pull/41',
      branch: 'mergecrew/run-1-cache',
      state: 'open',
    });
    const { svc, row, tx } = setup({ pendingApproval: { id: 'ar-old' } });
    const r = await svc.openPr('cs-1', 'web');
    expect(r).toEqual({
      ok: true,
      prNumber: 41,
      prUrl: 'https://github.com/acme/web/pull/41',
      approvalRequestId: 'ar-old',
    });
    expect(gh.openPullRequest).not.toHaveBeenCalled();
    expect(tx.approvalRequest.create).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'pr_open', prNumber: 41 });
  });

  it('keeps failing, clearly, when the branch on GitHub holds a different change', async () => {
    gh.pushPatchAsBranch.mockRejectedValueOnce(
      Object.assign(new Error('different change'), { name: 'BranchExistsError' }),
    );
    const { svc, row } = setup();
    const err = await svc.openPr('cs-1', 'web').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.message).toMatch(
      /mergecrew\/run-1-cache is already on GitHub with a different change/,
    );
    expect(gh.openPullRequest).not.toHaveBeenCalled();
    expect(row.status).toBe('blocked');
  });
});

describe('downloadPatch', () => {
  it('returns the whole kept patch with a <changeset-id>.patch name', async () => {
    const { svc } = setup();
    await expect(svc.downloadPatch('cs-1', 'web')).resolves.toEqual({
      filename: 'cs-1.patch',
      patch: PATCH,
    });
  });

  it('is a 404 when no patch was kept', async () => {
    await expect(setup({ patchUrl: null }).svc.downloadPatch('cs-1', 'web')).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('makes a safe filename', () => {
    expect(patchFilename('cs-1234abcd-mergecrew-run')).toBe('cs-1234abcd-mergecrew-run.patch');
    expect(patchFilename('../a"b\r\nc')).toBe('a-b--c.patch');
  });
});

describe('runAgain', () => {
  it('queues a typed task again and dismisses the changeset', async () => {
    const typed = issueTask({
      sourceKey: null,
      issueUrl: null,
      issueNumber: null,
      contextPaths: ['docs/ci.md'],
    });
    const { svc, tx, row, emit } = setup({ tasks: [typed] });
    const r = await svc.runAgain('cs-1', 'web');
    expect(r).toMatchObject({ ok: true, taskId: 'task-2', alreadyQueued: false });
    expect(tx.intentInboxItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        body: typed.body,
        contextPaths: ['docs/ci.md'],
        submittedByUserId: USER_A,
      }),
    });
    expect(row.droppedAt).toBeInstanceOf(Date);
    expect(tx.auditLogEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'changeset.blocked_run_again' }),
    });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CHANGESET_DROPPED',
        payload: { reason: 'run_again', taskId: 'task-2' },
      }),
    );
  });

  it('re-queues an issue task like re-applying the approval label', async () => {
    const { svc, tx } = setup({ tasks: [issueTask()] });
    await svc.runAgain('cs-1', 'web');
    expect(tx.intentInboxItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        sourceKey: 'github:issue:acme/web#7',
        issueNumber: 7,
        submittedByUserId: null,
      }),
    });
  });

  it('reuses a task already queued for the issue', async () => {
    const queued = issueTask({
      id: 'task-q',
      status: 'queued',
      pickedUpRunId: null,
      pickedUpRun: null,
      createdAt: new Date(),
    });
    const { svc, tx } = setup({ tasks: [issueTask(), queued] });
    const r = await svc.runAgain('cs-1', 'web');
    expect(r).toMatchObject({ taskId: 'task-q', alreadyQueued: true });
    expect(tx.intentInboxItem.create).not.toHaveBeenCalled();
  });

  it('refuses while a run works on the issue, and leaves the changeset as it was', async () => {
    const active = issueTask({
      id: 'task-a',
      pickedUpRunId: 'run-2',
      pickedUpRun: { status: 'running' },
      createdAt: new Date(),
    });
    const { svc, row } = setup({ tasks: [issueTask(), active] });
    await expect(svc.runAgain('cs-1', 'web')).rejects.toBeInstanceOf(ConflictError);
    expect(row.droppedAt).toBeNull();
  });

  it('says so when the run had no task', async () => {
    const { svc, row } = setup({ tasks: [] });
    await expect(svc.runAgain('cs-1', 'web')).rejects.toThrow(/No task was recorded/);
    expect(row.droppedAt).toBeNull();
  });

  it('queues once on a double click', async () => {
    const typed = issueTask({ sourceKey: null });
    const { svc, tx } = setup({ tasks: [typed] });
    await svc.runAgain('cs-1', 'web');
    await expect(svc.runAgain('cs-1', 'web')).rejects.toBeInstanceOf(ConflictError);
    expect(tx.intentInboxItem.create).toHaveBeenCalledTimes(1);
  });

  it('works for an old block with no kept patch', async () => {
    const { svc } = setup({ patchUrl: null, tasks: [issueTask({ sourceKey: null })] });
    await expect(svc.runAgain('cs-1', 'web')).resolves.toMatchObject({ ok: true });
  });
});

describe('dismiss', () => {
  it('marks it dropped, audits and records it; idempotent', async () => {
    const { svc, row, tx, emit } = setup({ patchUrl: null });
    const first = await svc.dismiss('cs-1', 'web');
    expect(first.alreadyDismissed).toBe(false);
    expect(row.droppedAt).toBeInstanceOf(Date);
    expect(row.status).toBe('blocked');
    const audit = (tx.auditLogEntry.create.mock.calls[0] as unknown as [{ data: any }])[0].data;
    expect(audit).toMatchObject({ actorUserId: USER_A, action: 'changeset.blocked_dismissed' });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CHANGESET_DROPPED', payload: { reason: 'dismissed' } }),
    );
    const again = await svc.dismiss('cs-1', 'web');
    expect(again.alreadyDismissed).toBe(true);
    expect(tx.auditLogEntry.create).toHaveBeenCalledTimes(1);
  });
});

describe('publicBlockedReason', () => {
  it('hides the storage URL and says whether a patch was kept', () => {
    expect(
      publicBlockedReason({ kind: 'blast_radius', deniedHits: [], patchUrl: PATCH_URL }),
    ).toEqual({
      kind: 'blast_radius',
      deniedHits: [],
      patchKept: true,
    });
    expect(publicBlockedReason({ kind: 'blast_radius', deniedHits: [] })).toMatchObject({
      patchKept: false,
    });
    expect(publicBlockedReason(null)).toBeNull();
  });
});
