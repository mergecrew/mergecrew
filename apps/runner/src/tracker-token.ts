import { sameRepoFullName } from '@mergecrew/db';
import type { VcsProvider } from '@mergecrew/adapters-vcs';

export type TrackerTokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: 'no_connected_repo' | 'repo_mismatch' | 'mint_failed'; message: string };

/**
 * Mint the GitHub App installation token the `github-issues` tracker
 * uses when the project has no TRACKER_TOKEN secret (#550).
 *
 * The App token may only act on the org's connected repository: a
 * tracker `repoFullName` that names any other repo is refused before a
 * token is minted. The token is down-scoped to that one repository and
 * to issues + metadata, and minting goes through the provider's
 * `authorizeInstallation` hook, so an installation that isn't bound to
 * the run's org is refused too.
 */
export async function mintTrackerInstallationToken(opts: {
  vcs: Pick<VcsProvider, 'getInstallationToken'>;
  trackerRepoFullName: string;
  connectedRepo: { installationId: string; repoId: string | null; repoFullName: string } | null;
}): Promise<TrackerTokenResult> {
  const { vcs, trackerRepoFullName, connectedRepo } = opts;
  if (!connectedRepo) {
    return { ok: false, reason: 'no_connected_repo', message: 'project has no connected repository' };
  }
  if (!sameRepoFullName(trackerRepoFullName, connectedRepo.repoFullName)) {
    return {
      ok: false,
      reason: 'repo_mismatch',
      message: `github-issues tracker repo ${trackerRepoFullName} is not the connected repo ${connectedRepo.repoFullName}`,
    };
  }
  try {
    const token = await vcs.getInstallationToken(connectedRepo.installationId, {
      repoId: connectedRepo.repoId ?? undefined,
      repoFullName: connectedRepo.repoFullName,
      permissions: { issues: 'write', metadata: 'read' },
    });
    return { ok: true, token };
  } catch (err) {
    return { ok: false, reason: 'mint_failed', message: err instanceof Error ? err.message : String(err) };
  }
}
