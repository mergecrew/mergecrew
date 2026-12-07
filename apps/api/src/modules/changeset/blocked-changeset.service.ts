import { Injectable, Logger } from '@nestjs/common';
import {
  ConflictError,
  ForbiddenError,
  INTENT_STATUS_QUEUED,
  NotFoundError,
  ValidationError,
  isIssueSourceKey,
  issuesClosedByRun,
  planIssueTask,
  roleAtLeast,
  type ExistingIssueTask,
} from '@mergecrew/domain';
import { getGitHubAppCredentials, splitGitPatch, type PatchFile } from '@mergecrew/adapters-vcs';
import { effectiveBaseBranch } from '@mergecrew/db';
import { scanChangesetBeforePush } from '@mergecrew/skills';
import { transcriptReaderFromEnv } from '@mergecrew/transcript-store';
import { PrismaService } from '../../common/prisma.service.js';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { EventlogService } from '../../common/eventlog.service.js';
import {
  blastRadiusBlock,
  blockedCommitMessage,
  blockedPrBody,
  deniedGlobFor,
  publicBlockedReason,
  secretPathsIn,
  type BlastRadiusBlock,
} from './blocked-changeset.js';

/** Most patch text the page gets; the file list always covers the whole patch. */
export const BLOCKED_PATCH_VIEW_MAX = 1_000_000;
/** Largest kept patch the API loads. */
const BLOCKED_PATCH_READ_MAX = 50 * 1024 * 1024;
const FINISHED_RUN_STATUSES = ['done', 'failed', 'cancelled'];
const BOT_NAME = 'Mergecrew Bot';
const BOT_EMAIL = 'bot@mergecrew.dev';

const NO_PATCH =
  "This change was blocked before Mergecrew kept blocked changes, so its diff wasn't saved. Run the task again, or dismiss it.";

export interface BlockedPatchFile {
  path: string;
  oldPath: string | null;
  status: PatchFile['status'];
  additions: number;
  deletions: number;
  binary: boolean;
  /** The denied glob this file hit, when it is one of the hits. */
  deniedGlob: string | null;
  /** A secret file (keys, `.env`, credentials): the PR can't be opened. */
  secret: boolean;
}

export interface BlockedPatchView {
  /** False when no patch was kept (older blocks) or it can't be read now. */
  kept: boolean;
  missingReason: 'not_kept' | 'unavailable' | null;
  deniedHits: { path: string; glob: string }[];
  files: BlockedPatchFile[];
  patch: string;
  truncated: boolean;
  /** Why "Open the PR anyway" isn't offered; null when it is. */
  openPrBlockedReason: string | null;
}

/** `<changeset-id>.patch`, with anything outside a safe filename charset replaced. */
export function patchFilename(csId: string): string {
  const safe = csId
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 120);
  return `${safe || 'changeset'}.patch`;
}

class OutboundSecretFound extends Error {
  constructor(public kinds: string[]) {
    super(`outbound secret scan: ${kinds.join(', ')}`);
  }
}

/**
 * What a person can do with a changeset the blast-radius gate blocked
 * (a hit on a denied path, so nothing was pushed): look at the patch the
 * runner kept, open the PR anyway as a held draft, queue the task again,
 * or dismiss it. Admin only; every action is audited and lands on the
 * changeset's timeline.
 */
@Injectable()
export class BlockedChangesetService {
  private readonly logger = new Logger(BlockedChangesetService.name);

  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private elSvc: EventlogService,
  ) {}

  private requireAdmin() {
    const t = this.tenant.require();
    if (!roleAtLeast(t.role, 'admin')) {
      throw new ForbiddenError('Acting on a blocked changeset needs the admin role.');
    }
    return t;
  }

  private async findBlocked(csId: string, projectSlug: string) {
    const t = this.requireAdmin();
    const cs = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.findFirst({
        where: {
          id: csId,
          organizationId: t.organizationId,
          project: { slug: projectSlug, organizationId: t.organizationId, deletedAt: null },
        },
      }),
    );
    if (!cs) throw new NotFoundError();
    if (cs.status !== 'blocked') {
      throw new ValidationError(`This changeset isn't blocked (it is ${cs.status}).`);
    }
    return { t, cs };
  }

  /** The kept patch text, or null when it can't be read here. */
  private async loadPatch(cs: { id: string }, block: BlastRadiusBlock): Promise<string | null> {
    if (!block.patchUrl) return null;
    const reader = transcriptReaderFromEnv();
    if (!reader) return null;
    try {
      const doc = (await reader.get(block.patchUrl, { maxBytes: BLOCKED_PATCH_READ_MAX })) as {
        changesetId?: unknown;
        patch?: unknown;
      } | null;
      if (!doc || typeof doc.patch !== 'string') return null;
      // The URL is ours, but check the object is this changeset's.
      if (doc.changesetId !== undefined && doc.changesetId !== cs.id) return null;
      return doc.patch;
    } catch (err) {
      this.logger.warn(`kept patch read failed: ${(err as Error)?.message ?? String(err)}`);
      return null;
    }
  }

  /** The kept patch of a blocked changeset, split per file, with the denied hits. */
  async patch(csId: string, projectSlug: string): Promise<BlockedPatchView> {
    const { cs } = await this.findBlocked(csId, projectSlug);
    const block = blastRadiusBlock(cs.blockedReason);
    const deniedHits = block?.deniedHits ?? [];
    const empty = (missingReason: 'not_kept' | 'unavailable', why: string): BlockedPatchView => ({
      kept: false,
      missingReason,
      deniedHits,
      files: [],
      patch: '',
      truncated: false,
      openPrBlockedReason: why,
    });
    if (!block?.patchUrl) return empty('not_kept', NO_PATCH);
    const patch = await this.loadPatch(cs, block);
    if (patch === null) {
      return empty(
        'unavailable',
        "The kept diff can't be read right now, so the PR can't be opened from here.",
      );
    }
    const files = splitGitPatch(patch);
    const secrets = new Set(secretPathsIn(files));
    const view: BlockedPatchFile[] = files.map((f) => ({
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
      deniedGlob: deniedGlobFor(deniedHits, f.path, f.oldPath),
      secret: secrets.has(f.path) || (!!f.oldPath && secrets.has(f.oldPath)),
    }));
    return {
      kept: true,
      missingReason: null,
      deniedHits,
      files: view,
      patch: patch.slice(0, BLOCKED_PATCH_VIEW_MAX),
      truncated: patch.length > BLOCKED_PATCH_VIEW_MAX,
      openPrBlockedReason:
        secrets.size > 0
          ? `It changes secret files (${[...secrets].slice(0, 5).join(', ')}), which Mergecrew never pushes.`
          : files.length === 0
            ? 'The kept diff is empty.'
            : null,
    };
  }

  /**
   * The whole kept patch as a file, for someone to apply by hand (for
   * example a change to workflow files GitHub won't take from the App).
   */
  async downloadPatch(
    csId: string,
    projectSlug: string,
  ): Promise<{ filename: string; patch: string }> {
    const { cs } = await this.findBlocked(csId, projectSlug);
    const block = blastRadiusBlock(cs.blockedReason);
    if (!block?.patchUrl) throw new NotFoundError(NO_PATCH);
    const patch = await this.loadPatch(cs, block);
    if (patch === null)
      throw new NotFoundError("The kept diff can't be read right now. Try again later.");
    return { filename: patchFilename(cs.id), patch };
  }

  /**
   * Open the PR anyway. Applies the kept patch on the base branch in a
   * throwaway clone (git apply only, nothing runs), runs the same
   * outbound secret scan as the runner, pushes the changeset's
   * `mergecrew/…` branch and opens a draft PR held by a `blast_radius`
   * approval request, so auto-merge never merges it on its own.
   */
  async openPr(csId: string, projectSlug: string) {
    const { t, cs } = await this.findBlocked(csId, projectSlug);
    if (cs.droppedAt) throw new ValidationError('This changeset was dismissed.');
    if (cs.prNumber != null)
      throw new ConflictError(`A pull request (#${cs.prNumber}) is already open for it.`);
    const block = blastRadiusBlock(cs.blockedReason);
    if (!block) {
      throw new ValidationError(
        'Only changesets blocked by the blast-radius guardrail can be opened from here.',
      );
    }
    if (!block.patchUrl) throw new ValidationError(NO_PATCH);
    const patch = await this.loadPatch(cs, block);
    if (patch === null)
      throw new ValidationError("The kept diff can't be read right now. Try again later.");
    const files = splitGitPatch(patch);
    if (files.length === 0)
      throw new ValidationError('The kept diff is empty, so there is nothing to open.');
    const secrets = secretPathsIn(files);
    if (secrets.length > 0) {
      throw new ValidationError('This change touches secret files, which Mergecrew never pushes.', {
        paths: secrets.slice(0, 20),
      });
    }

    const run = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.dailyRun.findFirst({
        where: { id: cs.dailyRunId, organizationId: t.organizationId },
        select: { status: true },
      }),
    );
    if (run && !FINISHED_RUN_STATUSES.includes(run.status)) {
      throw new ConflictError(
        'The run that made this change is still going. Wait for it to finish.',
      );
    }
    const workflowRunId =
      cs.workflowRunId ??
      (
        await this.prisma.withTenant(t.organizationId, (tx) =>
          tx.workflowRun.findFirst({
            where: { dailyRunId: cs.dailyRunId, organizationId: t.organizationId },
            orderBy: { startedAt: 'desc' },
            select: { id: true },
          }),
        )
      )?.id;
    if (!workflowRunId)
      throw new ValidationError('No workflow run is recorded for this changeset.');

    const repo = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.connectedRepo.findUnique({ where: { projectId: cs.projectId } }),
    );
    if (!repo || repo.disabledAt)
      throw new ValidationError('The project has no connected repository.');
    if (repo.vcsProvider && repo.vcsProvider !== 'github') {
      throw new ValidationError(
        'Opening a blocked change is only available for GitHub repositories today.',
      );
    }
    const creds = getGitHubAppCredentials();
    if (!creds) throw new ValidationError('The GitHub App is not configured on this server.');
    const provider = githubProviderForOrg(this.prisma, t.organizationId, creds);
    const baseBranch = effectiveBaseBranch(repo);
    const repoRef = {
      installationId: repo.installationId,
      repoId: repo.repoId ?? undefined,
      repoFullName: repo.repoFullName,
      defaultBranch: baseBranch,
    };

    const issueTasks = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.findMany({
        where: {
          organizationId: t.organizationId,
          pickedUpRunId: cs.dailyRunId,
          sourceKey: { startsWith: 'github:issue:' },
        },
        select: { sourceKey: true },
      }),
    );
    const title = cs.title;
    const body = blockedPrBody({
      whyParagraph: cs.whyParagraph,
      deniedHits: block.deniedHits,
      baseBranch,
      closesIssues: issuesClosedByRun(
        issueTasks.map((i) => i.sourceKey),
        repo.repoFullName,
      ),
    });

    try {
      await provider.pushPatchAsBranch(repoRef, {
        baseBranch,
        branch: cs.branch,
        patch,
        message: blockedCommitMessage(title, cs.whyParagraph),
        authorName: BOT_NAME,
        authorEmail: BOT_EMAIL,
        beforePush: async (dir) => {
          const leaks = await scanChangesetBeforePush({
            workspacePath: dir,
            branch: cs.branch,
            baseBranch,
            title,
            body,
          });
          if (leaks.length > 0)
            throw new OutboundSecretFound([...new Set(leaks.map((l) => l.kind))]);
        },
      });
    } catch (err) {
      throw this.pushError(err, baseBranch, cs.branch);
    }

    // Resumable: an earlier attempt may have pushed the branch, or even
    // opened the PR, and failed before recording it. Reuse what's there.
    const pr =
      (await provider.findOpenPullRequestForBranch(repoRef, cs.branch)) ??
      (await provider.openPullRequest(repoRef, {
        head: cs.branch,
        base: baseBranch,
        title,
        body,
        draft: true,
      }));
    const now = new Date();
    const pending = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.approvalRequest.findFirst({
        where: { changesetId: cs.id, reason: 'blast_radius', resolvedAt: null },
        select: { id: true },
      }),
    );
    const approval =
      pending ??
      (await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.approvalRequest.create({
          data: {
            organizationId: t.organizationId,
            projectId: cs.projectId,
            workflowRunId,
            changesetId: cs.id,
            reason: 'blast_radius',
            details: {
              deniedHits: block.deniedHits,
              openedAnyway: true,
              openedByUserId: t.userId,
              prNumber: pr.number,
              prUrl: pr.url,
            } as any,
            requiredRole: 'admin',
          },
        }),
      ));
    // Keep the block as history: what fired, and who opened it anyway.
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.updateMany({
        where: { id: cs.id, organizationId: t.organizationId, status: 'blocked' },
        data: {
          status: 'pr_open',
          prNumber: pr.number,
          prUrl: pr.url,
          blockedReason: {
            ...block.raw,
            openedAnyway: { byUserId: t.userId, at: now.toISOString() },
          } as any,
          updatedAt: now,
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'changeset.blocked_pr_opened',
          target: { changesetId: cs.id, projectId: cs.projectId },
          metadata: {
            prNumber: pr.number,
            prUrl: pr.url,
            branch: cs.branch,
            deniedHits: block.deniedHits,
            approvalRequestId: approval.id,
          } as any,
        },
      }),
    );
    await this.elSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: cs.projectId,
      dailyRunId: cs.dailyRunId,
      workflowRunId,
      changesetId: cs.id,
      type: 'CHANGESET_OPENED',
      actor: { kind: 'user', id: t.userId },
      payload: {
        prNumber: pr.number,
        prUrl: pr.url,
        branch: cs.branch,
        source: 'blocked_override',
      },
    });
    return {
      ok: true as const,
      prNumber: pr.number,
      prUrl: pr.url,
      approvalRequestId: approval.id,
    };
  }

  private pushError(err: unknown, baseBranch: string, branch: string): Error {
    if (err instanceof OutboundSecretFound) {
      return new ValidationError(
        'The outbound secret scan found what looks like a credential in this change, so nothing was pushed.',
        { kinds: err.kinds },
      );
    }
    const e = err as { name?: string; message?: string } | null;
    if (e?.name === 'PatchApplyError') {
      return new ValidationError(
        `This change no longer applies cleanly on ${baseBranch}. Run the task again to redo it on the current code.`,
      );
    }
    if (/workflow/i.test(e?.message ?? '') && /refus|reject|permission/i.test(e?.message ?? '')) {
      return new ValidationError(
        "GitHub refused the push: the Mergecrew GitHub App can't change workflow files without the Workflows permission. Download the patch and apply it yourself.",
      );
    }
    if (
      e?.name === 'BranchExistsError' ||
      /already exists|non-fast-forward|fetch first|\[rejected\]/i.test(e?.message ?? '')
    ) {
      return new ConflictError(
        `A branch named ${branch} is already on GitHub with a different change, and Mergecrew won't overwrite it. Delete that branch on GitHub and try again, or download the patch and apply it yourself.`,
      );
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  /**
   * Run the task again: queue the task the blocked run picked up once
   * more (for a GitHub issue, the same as a maintainer re-applying the
   * approval label) and dismiss this changeset.
   */
  async runAgain(csId: string, projectSlug: string) {
    const { t, cs } = await this.findBlocked(csId, projectSlug);
    const task = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: {
          organizationId: t.organizationId,
          projectId: cs.projectId,
          pickedUpRunId: cs.dailyRunId,
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
    if (!task) {
      throw new ValidationError(
        'No task was recorded for the run that made this change, so there is nothing to queue again. Add a task on the Tasks page.',
      );
    }
    // Claim the changeset first, so a double click queues the task once.
    const droppedAt = new Date();
    const claimed = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.updateMany({
        where: { id: cs.id, organizationId: t.organizationId, status: 'blocked', droppedAt: null },
        data: { droppedAt, updatedAt: droppedAt },
      }),
    );
    if (claimed.count !== 1) {
      throw new ConflictError('This changeset was already dismissed or queued again.');
    }
    let queued: { taskId: string; alreadyQueued: boolean };
    try {
      queued = await this.queueAgain(t, cs.projectId, task);
    } catch (err) {
      await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.changeset.updateMany({
          where: { id: cs.id, organizationId: t.organizationId, droppedAt },
          data: { droppedAt: null },
        }),
      );
      throw err;
    }
    const { taskId, alreadyQueued } = queued;

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'changeset.blocked_run_again',
          target: { changesetId: cs.id, projectId: cs.projectId },
          metadata: { taskId, fromTaskId: task.id, sourceKey: task.sourceKey, alreadyQueued },
        },
      }),
    );
    await this.elSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: cs.projectId,
      dailyRunId: cs.dailyRunId,
      changesetId: cs.id,
      type: 'CHANGESET_DROPPED',
      actor: { kind: 'user', id: t.userId },
      payload: { reason: 'run_again', taskId },
    });
    return { ok: true as const, taskId, alreadyQueued, droppedAt: droppedAt.toISOString() };
  }

  /**
   * Queue `task` once more. A GitHub issue task follows the issue sync's
   * rules for an explicit re-trigger (`planIssueTask`): never while a run
   * works on it, and a task already queued for the issue is reused.
   */
  private async queueAgain(
    t: { organizationId: string; userId: string },
    projectId: string,
    task: {
      id: string;
      projectId: string;
      body: string;
      sourceKey: string | null;
      contextPaths: string[];
      issueUrl: string | null;
      issueNumber: number | null;
      queueRank: number | null;
    },
  ): Promise<{ taskId: string; alreadyQueued: boolean }> {
    if (!isIssueSourceKey(task.sourceKey)) {
      const created = await this.createTask(t, task, false);
      return { taskId: created.id, alreadyQueued: false };
    }
    const rows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.findMany({
        where: { organizationId: t.organizationId, projectId, sourceKey: task.sourceKey },
        orderBy: { createdAt: 'desc' },
        include: { pickedUpRun: { select: { status: true } } },
      }),
    );
    const existing: ExistingIssueTask[] = rows.map((r) => ({
      id: r.id,
      status: r.status,
      body: r.body,
      cancelReason: r.cancelReason,
      createdAt: r.createdAt,
      runActive: r.pickedUpRun ? !FINISHED_RUN_STATUSES.includes(r.pickedUpRun.status) : false,
      queueRank: r.queueRank,
    }));
    const action = planIssueTask({
      verdict: { queue: true, via: 'approval_label' },
      existing,
      body: task.body,
      trigger: 'explicit',
    });
    if (action.kind === 'create') {
      const created = await this.createTask(t, task, true);
      return { taskId: created.id, alreadyQueued: created.alreadyQueued };
    }
    if (action.kind === 'none' && action.reason === 'run_active') {
      throw new ConflictError('A run is working on this issue right now.');
    }
    const queued = rows.find((r) => r.status === INTENT_STATUS_QUEUED);
    if (queued) return { taskId: queued.id, alreadyQueued: true };
    throw new ConflictError('This task cannot be queued again right now.');
  }

  /** A new queued copy of `task`; for an issue, a lost race to the unique index means it's queued already. */
  private async createTask(
    t: { organizationId: string; userId: string },
    task: {
      projectId: string;
      body: string;
      sourceKey: string | null;
      contextPaths: string[];
      issueUrl: string | null;
      issueNumber: number | null;
      queueRank: number | null;
    },
    isIssue: boolean,
  ): Promise<{ id: string; alreadyQueued: boolean }> {
    try {
      const row = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.intentInboxItem.create({
          data: {
            organizationId: t.organizationId,
            projectId: task.projectId,
            submittedByUserId: isIssue ? null : t.userId,
            body: task.body,
            sourceKey: task.sourceKey,
            contextPaths: task.contextPaths,
            issueUrl: task.issueUrl,
            issueNumber: task.issueNumber,
            queueRank: task.queueRank,
          },
        }),
      );
      return { id: row.id, alreadyQueued: false };
    } catch (err) {
      if (!isIssue || (err as { code?: string })?.code !== 'P2002') throw err;
      const queued = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.intentInboxItem.findFirst({
          where: {
            projectId: task.projectId,
            sourceKey: task.sourceKey,
            status: INTENT_STATUS_QUEUED,
          },
          select: { id: true },
        }),
      );
      if (!queued) throw err;
      return { id: queued.id, alreadyQueued: true };
    }
  }

  /** Dismiss: mark the blocked changeset dropped so it stops asking for attention. Idempotent. */
  async dismiss(csId: string, projectSlug: string) {
    const { t, cs } = await this.findBlocked(csId, projectSlug);
    if (cs.droppedAt)
      return { ok: true as const, droppedAt: cs.droppedAt.toISOString(), alreadyDismissed: true };
    const droppedAt = new Date();
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.update({
        where: { id: cs.id, organizationId: t.organizationId },
        data: { droppedAt, updatedAt: droppedAt },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'changeset.blocked_dismissed',
          target: { changesetId: cs.id, projectId: cs.projectId },
          metadata: { blockedReason: publicBlockedReason(cs.blockedReason) as any },
        },
      }),
    );
    await this.elSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: cs.projectId,
      dailyRunId: cs.dailyRunId,
      changesetId: cs.id,
      type: 'CHANGESET_DROPPED',
      actor: { kind: 'user', id: t.userId },
      payload: { reason: 'dismissed' },
    });
    return { ok: true as const, droppedAt: droppedAt.toISOString(), alreadyDismissed: false };
  }
}
