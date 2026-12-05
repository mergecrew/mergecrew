import { installationAuthorizerForOrg, sameRepoFullName, withTenant } from '@mergecrew/db';
import {
  createBoundGitHubProvider,
  getGitHubAppCredentials,
  type GitHubProvider,
} from '@mergecrew/adapters-vcs';
import { GitHubIssuesProvider } from '@mergecrew/adapters-tracker';
import {
  appBotLoginFromEnv,
  issueIntakeSettings,
  type IssueIntakeSettings,
} from '@mergecrew/domain';

/** A project whose GitHub Issues tracker points at its connected repo. */
export interface IssueSyncTarget {
  organizationId: string;
  projectId: string;
  installationId: string;
  repoId: string | null;
  /** The connected repo's canonical `owner/repo`. */
  repoFullName: string;
  settings: IssueIntakeSettings;
  /**
   * Budget profile names in the project's current lifecycle, in
   * declaration order. An issue label naming one tags the task with it.
   */
  budgetProfiles?: string[];
}

/** Budget profile names declared by a parsed lifecycle (`budgetProfiles:` keys). */
export function lifecycleBudgetProfiles(parsed: unknown): string[] {
  const profiles = (parsed as { budgetProfiles?: unknown } | null)?.budgetProfiles;
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return [];
  return Object.keys(profiles);
}

/**
 * The project's issue-sync target, or null when it has no enabled
 * GitHub Issues tracker on its enabled, connected GitHub repo. Only the
 * connected repo is ever used: the tracker config naming another repo
 * disables the sync for the project.
 */
export async function loadIssueSyncTarget(
  organizationId: string,
  projectId: string,
): Promise<IssueSyncTarget | null> {
  const project = await withTenant(organizationId, (tx) =>
    tx.project.findFirst({
      where: { id: projectId, organizationId, deletedAt: null, archivedAt: null },
      select: {
        connectedRepo: {
          select: {
            vcsProvider: true,
            installationId: true,
            repoId: true,
            repoFullName: true,
            disabledAt: true,
          },
        },
        trackerTarget: { select: { adapterId: true, config: true, disabledAt: true } },
      },
    }),
  );
  const repo = project?.connectedRepo;
  const tracker = project?.trackerTarget;
  if (!repo || repo.disabledAt || repo.vcsProvider !== 'github') return null;
  if (!tracker || tracker.disabledAt || tracker.adapterId !== 'github-issues') return null;
  const trackerRepo = (tracker.config as { repoFullName?: unknown } | null)?.repoFullName;
  if (typeof trackerRepo !== 'string' || !sameRepoFullName(trackerRepo, repo.repoFullName))
    return null;
  const lifecycle = await withTenant(organizationId, (tx) =>
    tx.lifecycle.findFirst({
      where: { projectId },
      orderBy: { version: 'desc' },
      select: { parsed: true },
    }),
  );
  return {
    organizationId,
    projectId,
    installationId: repo.installationId,
    repoId: repo.repoId ?? null,
    repoFullName: repo.repoFullName,
    settings: issueIntakeSettings(tracker.config),
    budgetProfiles: lifecycleBudgetProfiles(lifecycle?.parsed),
  };
}

const MAX_ORG_PROVIDERS = 200;
const providers = new Map<string, GitHubProvider>();

/**
 * One bound GitHub App provider per org, kept so installation tokens are
 * reused (the App auth caches them) instead of minted per event. Every
 * mint is checked against the org ↔ installation binding.
 */
export function appProviderForOrg(organizationId: string): GitHubProvider | null {
  const hit = providers.get(organizationId);
  if (hit) return hit;
  const creds = getGitHubAppCredentials();
  if (!creds) return null;
  const vcs = createBoundGitHubProvider({
    ...creds,
    authorizeInstallation: installationAuthorizerForOrg(organizationId, withTenant),
  });
  if (providers.size >= MAX_ORG_PROVIDERS) {
    const oldest = providers.keys().next().value;
    if (oldest !== undefined) providers.delete(oldest);
  }
  providers.set(organizationId, vcs);
  return vcs;
}

/**
 * A GitHub Issues client for the target's repo, using an installation
 * token scoped to that one repository with issues:write + metadata:read.
 * Null when the GitHub App isn't configured on this server.
 */
export async function issuesClientFor(
  target: IssueSyncTarget,
): Promise<GitHubIssuesProvider | null> {
  const vcs = appProviderForOrg(target.organizationId);
  if (!vcs) return null;
  const token = await vcs.getInstallationToken(target.installationId, {
    repoId: target.repoId ?? undefined,
    repoFullName: target.repoFullName,
    permissions: { issues: 'write', metadata: 'read' },
  });
  return new GitHubIssuesProvider({
    installationToken: token,
    repoFullName: target.repoFullName,
    approvalLabel: target.settings.approvalLabel,
    appBotLogin: appBotLoginFromEnv(),
  });
}
