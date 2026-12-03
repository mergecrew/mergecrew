import { Injectable } from '@nestjs/common';
import { getGitHubAppCredentials } from '@mergecrew/adapters-vcs';
import { effectiveBaseBranch } from '@mergecrew/db';
import {
  CANCEL_REASON_USER,
  composeTaskBody,
  INTENT_STATUS_CANCELLED,
  INTENT_STATUS_QUEUED,
  isMarkdownPath,
  MergecrewError,
  normalizeContextPaths,
  NotFoundError,
  TASK_CONTEXT_MAX_PATHS,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
  ValidationError,
} from '@mergecrew/domain';
import { PrismaService } from '../../common/prisma.service.js';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { TenantContextService } from '../../common/tenant-context.service.js';

export interface CreateIntentInput {
  /** Legacy single-text form (onboarding, discovery picker, API users). */
  body?: string;
  title?: string;
  /** Markdown. */
  description?: string;
  /** Repo files / folders (folders end in `/`) to read before planning. */
  contextPaths?: string[];
  /** Name of a lifecycle `budgetProfiles` entry. */
  budgetProfile?: string | null;
}

export interface RepoTreeEntry {
  path: string;
  type: 'file' | 'dir';
}

export interface RepoTreeResult {
  repoFullName: string;
  ref: string;
  /** Markdown files, and the folders that contain at least one. */
  entries: RepoTreeEntry[];
  /** GitHub cut the tree short, or we capped the list. */
  truncated: boolean;
}

/** Most entries the picker gets; plenty for docs folders. */
export const REPO_TREE_MAX_ENTRIES = 5000;
const TREE_CACHE_MS = 60_000;
const TREE_CACHE_MAX = 100;
const LIST_LIMIT = 200;

/**
 * Keep markdown files and the folders that lead to them. A folder with no
 * markdown anywhere under it is noise for a docs picker.
 */
export function markdownTree(entries: RepoTreeEntry[]): RepoTreeEntry[] {
  const files = entries.filter((e) => e.type === 'file' && isMarkdownPath(e.path));
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const out: RepoTreeEntry[] = [
    ...[...dirs].map((path) => ({ path, type: 'dir' as const })),
    ...files.map((f) => ({ path: f.path, type: 'file' as const })),
  ];
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

@Injectable()
export class IntentInboxService {
  private treeCache = new Map<string, { at: number; value: RepoTreeResult }>();

  constructor(private prisma: PrismaService, private tenant: TenantContextService) {}

  private async project(projectSlug: string, opts: { withRepo?: boolean } = {}) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({
        where: { slug: projectSlug, organizationId: t.organizationId },
        ...(opts.withRepo ? { include: { connectedRepo: true } } : {}),
      }),
    );
    if (!project) throw new NotFoundError();
    return { t, project: project as typeof project & { connectedRepo?: any } };
  }

  /** Newest first, with the run that picked each task up. */
  async list(projectSlug: string) {
    const { t, project } = await this.project(projectSlug);
    const items = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'desc' },
        take: LIST_LIMIT,
        include: {
          pickedUpRun: { select: { id: true, status: true, startedAt: true, finishedAt: true } },
          user: { select: { name: true, email: true } },
        },
      }),
    );
    return {
      items: items.map(({ user, ...rest }) => ({
        ...rest,
        submittedBy: user ? (user.name ?? user.email) : null,
      })),
    };
  }

  /** What the "New task" form can offer for this project. */
  async options(projectSlug: string) {
    const { t, project } = await this.project(projectSlug, { withRepo: true });
    const profiles = await this.budgetProfileNames(t.organizationId, project.id);
    const repo = project.connectedRepo;
    return {
      budgetProfiles: profiles,
      repo:
        repo && !repo.disabledAt
          ? { repoFullName: repo.repoFullName as string, ref: effectiveBaseBranch(repo), provider: repo.vcsProvider as string }
          : null,
    };
  }

  private async budgetProfileNames(organizationId: string, projectId: string): Promise<string[]> {
    const lc = await this.prisma.withTenant(organizationId, (tx) =>
      tx.lifecycle.findFirst({
        where: { projectId },
        orderBy: { version: 'desc' },
        select: { parsed: true },
      }),
    );
    const profiles = (lc?.parsed as { budgetProfiles?: Record<string, unknown> } | null)?.budgetProfiles;
    return profiles && typeof profiles === 'object' ? Object.keys(profiles).sort() : [];
  }

  async create(projectSlug: string, input: CreateIntentInput) {
    const { t, project } = await this.project(projectSlug);
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const description = typeof input.description === 'string' ? input.description : '';
    const legacyBody = typeof input.body === 'string' ? input.body.trim() : '';
    if (!title && !legacyBody) throw new ValidationError('Give the task a title.');
    if (title.length > TASK_TITLE_MAX) {
      throw new ValidationError(`The title can be at most ${TASK_TITLE_MAX} characters.`);
    }
    if (description.length > TASK_DESCRIPTION_MAX || legacyBody.length > TASK_DESCRIPTION_MAX) {
      throw new ValidationError(`The description can be at most ${TASK_DESCRIPTION_MAX} characters.`);
    }

    const { paths, invalid } = normalizeContextPaths(input.contextPaths);
    if (invalid.length > 0) {
      throw new ValidationError('Some context paths are not paths inside the repository.', { invalid });
    }
    if (paths.length > TASK_CONTEXT_MAX_PATHS) {
      throw new ValidationError(`Pick at most ${TASK_CONTEXT_MAX_PATHS} files or folders.`);
    }

    let budgetProfile: string | null = null;
    if (input.budgetProfile) {
      const names = await this.budgetProfileNames(t.organizationId, project.id);
      if (!names.includes(input.budgetProfile)) {
        throw new ValidationError(`There is no budget profile named "${input.budgetProfile}" in this project's lifecycle.`);
      }
      budgetProfile = input.budgetProfile;
    }

    const body = title
      ? composeTaskBody({ title, description, budgetProfile })
      : budgetProfile
        ? `[${budgetProfile}] ${legacyBody}`
        : legacyBody;

    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.create({
        data: {
          organizationId: t.organizationId,
          projectId: project.id,
          submittedByUserId: t.userId,
          body,
          contextPaths: paths,
        },
      }),
    );
  }

  /** Withdraw a task that no run has picked up yet. */
  async cancel(projectSlug: string, intentId: string) {
    const { t, project } = await this.project(projectSlug);
    const flipped = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.updateMany({
        where: { id: intentId, projectId: project.id, status: INTENT_STATUS_QUEUED },
        data: { status: INTENT_STATUS_CANCELLED, cancelReason: CANCEL_REASON_USER },
      }),
    );
    if (flipped.count === 1) return { id: intentId, status: INTENT_STATUS_CANCELLED };
    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.intentInboxItem.findFirst({ where: { id: intentId, projectId: project.id }, select: { status: true } }),
    );
    if (!row) throw new NotFoundError('task not found');
    throw new MergecrewError(
      'CONFLICT',
      row.status === INTENT_STATUS_CANCELLED
        ? 'This task was already cancelled.'
        : 'A run already picked this task up, so it can no longer be cancelled.',
      { status: row.status },
      409,
    );
  }

  /**
   * Markdown files and folders in the connected repo, at the branch runs
   * work from. The installation comes from the project's own connected
   * repo row and every token mint is checked against the org binding
   * (githubProviderForOrg); nothing about the repo is taken from the client.
   */
  async repoTree(projectSlug: string): Promise<RepoTreeResult> {
    const { t, project } = await this.project(projectSlug, { withRepo: true });
    const repo = project.connectedRepo;
    if (!repo || repo.disabledAt) {
      throw new ValidationError('Connect a GitHub repository to pick files from it.');
    }
    if (repo.vcsProvider !== 'github') {
      throw new ValidationError('Picking files is only available for GitHub repositories today.');
    }
    const creds = getGitHubAppCredentials();
    if (!creds) throw new ValidationError('The GitHub App is not configured on this server.');
    const ref = effectiveBaseBranch(repo);
    const key = `${t.organizationId}:${repo.id}:${repo.installationId}:${repo.repoFullName}:${ref}`;
    const hit = this.treeCache.get(key);
    if (hit && Date.now() - hit.at < TREE_CACHE_MS) return hit.value;

    const gh = githubProviderForOrg(this.prisma, t.organizationId, creds);
    const tree = await gh.listTree(
      {
        installationId: repo.installationId,
        repoId: repo.repoId ?? undefined,
        repoFullName: repo.repoFullName,
        defaultBranch: ref,
      },
      ref,
    );
    const md = markdownTree(tree.entries);
    const value: RepoTreeResult = {
      repoFullName: repo.repoFullName,
      ref,
      entries: md.slice(0, REPO_TREE_MAX_ENTRIES),
      truncated: tree.truncated || md.length > REPO_TREE_MAX_ENTRIES,
    };
    if (this.treeCache.size >= TREE_CACHE_MAX) {
      const oldest = this.treeCache.keys().next().value;
      if (oldest !== undefined) this.treeCache.delete(oldest);
    }
    this.treeCache.set(key, { at: Date.now(), value });
    return value;
  }
}
