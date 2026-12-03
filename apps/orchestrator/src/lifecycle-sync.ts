import type { Logger } from 'pino';
import { effectiveBaseBranch, installationAuthorizerForOrg, withTenant } from '@mergecrew/db';
import { parseMergecrewYaml } from '@mergecrew/config-yaml';
import { createBoundGitHubProvider, getGitHubAppCredentials } from '@mergecrew/adapters-vcs';
import type { MergecrewConfig } from '@mergecrew/domain';

const CONFIG_PATH = 'mergecrew.yaml';

type SyncOutcome =
  | { synced: false; reason: string }
  | { synced: true; version: number };

/** Reads `mergecrew.yaml` from the project's connected repo; throws when it isn't there. */
export type RepoFileReader = (repo: {
  installationId: string;
  repoId: string | null;
  repoFullName: string;
  defaultBranch: string;
  basePrBranch: string | null;
}) => Promise<string>;

/**
 * The lifecycle a repo's `mergecrew.yaml` describes, stored exactly as
 * written: the same rule as saving from the Lifecycle page
 * (LifecycleService.upsertFromYaml). The built-in default workflows and
 * agents are not merged in; a built-in agent the file names without
 * defining falls back to its default definition in the runner. Throws
 * when the YAML doesn't parse or fails the schema.
 */
export function lifecycleFromRepoYaml(yaml: string): MergecrewConfig {
  return parseMergecrewYaml(yaml).parsed;
}

/**
 * Pull `mergecrew.yaml` from the project's connected repo at run-start and
 * persist it as a new Lifecycle version when it differs from the last
 * snapshot. Stored as written (`lifecycleFromRepoYaml`), like a lifecycle
 * saved from the Lifecycle page.
 *
 * Skipped silently when:
 *   - the project has no connected repo (manual / pre-onboarding runs)
 *   - the GitHub App env isn't configured (dev without OAuth)
 *   - the file is missing in the repo (project hasn't opted in)
 *   - the yaml hasn't changed since the last persisted version
 *
 * Parse failures are logged but non-fatal — the run continues with whatever
 * lifecycle version is already in the DB.
 */
export async function syncLifecycleFromRepo(opts: {
  organizationId: string;
  projectId: string;
  logger: Logger;
  /** Tests: read the file without GitHub. */
  readRepoFile?: RepoFileReader;
}): Promise<SyncOutcome> {
  const { organizationId, projectId, logger } = opts;

  let readRepoFile = opts.readRepoFile;
  if (!readRepoFile) {
    const ghCreds = getGitHubAppCredentials();
    if (!ghCreds) {
      return { synced: false, reason: 'github-app-not-configured' };
    }
    // Refuse installations not bound to this org (org_github_installations).
    const vcs = createBoundGitHubProvider({
      ...ghCreds,
      authorizeInstallation: installationAuthorizerForOrg(organizationId, withTenant),
    });
    readRepoFile = async (repo) => {
      const baseBranch = effectiveBaseBranch(repo);
      const file = await vcs.getFileAt(
        {
          installationId: repo.installationId,
          repoId: repo.repoId ?? undefined,
          repoFullName: repo.repoFullName,
          defaultBranch: baseBranch,
        },
        baseBranch,
        CONFIG_PATH,
      );
      return Buffer.from(file.contentBase64, 'base64').toString('utf-8');
    };
  }

  const repo = await withTenant(organizationId, (tx) =>
    tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
  );
  if (!repo) return { synced: false, reason: 'no-connected-repo' };

  let yaml: string;
  try {
    yaml = await readRepoFile(repo);
  } catch (e: any) {
    logger.debug({ err: e?.message ?? e }, 'lifecycle-sync: mergecrew.yaml not in repo');
    return { synced: false, reason: 'no-yaml-in-repo' };
  }

  const last = await withTenant(organizationId, (tx) =>
    tx.lifecycle.findFirst({ where: { projectId }, orderBy: { version: 'desc' } }),
  );
  if (last?.sourceYaml === yaml) {
    return { synced: false, reason: 'unchanged' };
  }

  let parsed: MergecrewConfig;
  try {
    parsed = lifecycleFromRepoYaml(yaml);
  } catch (e: any) {
    logger.warn(
      { projectId, err: e?.message ?? e },
      'lifecycle-sync: mergecrew.yaml in repo failed to parse; keeping last DB version',
    );
    return { synced: false, reason: 'parse-failed' };
  }

  const nextVersion = (last?.version ?? 0) + 1;
  const created = await withTenant(organizationId, (tx) =>
    tx.lifecycle.create({
      data: {
        organizationId,
        projectId,
        version: nextVersion,
        sourceYaml: yaml,
        parsed: parsed as any,
      },
    }),
  );
  logger.info(
    { projectId, version: nextVersion, lifecycleId: created.id },
    'lifecycle-sync: pulled new mergecrew.yaml from repo',
  );
  return { synced: true, version: nextVersion };
}

