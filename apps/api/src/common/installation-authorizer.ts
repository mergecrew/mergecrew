import { ForbiddenError } from '@mergecrew/domain';
import { isInstallationBoundToOrg } from '@mergecrew/db';
import type { PrismaService } from './prisma.service.js';

/**
 * `authorizeInstallation` hook for every GitHub App provider the API
 * builds (`GitHubProvider`, `GitHubActionsProvider`). The provider calls
 * it before minting any installation token, so a `connected_repos` /
 * deploy-target row whose installation isn't bound to `organizationId`
 * in `org_github_installations` can't be used to read or write GitHub.
 * Throws a 403 {@link ForbiddenError}.
 */
export function installationAuthorizer(
  prisma: Pick<PrismaService, 'withTenant'>,
  organizationId: string,
): (installationId: string) => Promise<void> {
  return async (installationId) => {
    const ok = await prisma.withTenant(organizationId, (tx) =>
      isInstallationBoundToOrg(tx, organizationId, installationId),
    );
    if (!ok) {
      throw new ForbiddenError('GitHub App installation is not connected to this organization', {
        reason: 'INSTALLATION_NOT_BOUND',
      });
    }
  };
}
