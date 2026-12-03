import { createBoundGitHubActionsProvider, type GitHubActionsProvider } from '@mergecrew/adapters-deploy';
import { installationAuthorizer } from './installation-authorizer.js';
import type { GitHubAppCreds } from './github-providers.js';
import type { PrismaService } from './prisma.service.js';

/**
 * Same as `githubProviderForOrg` for the GitHub Actions deploy adapter:
 * token mints are refused unless the installation is bound to
 * `organizationId`.
 */
export function githubActionsProviderForOrg(
  prisma: Pick<PrismaService, 'withTenant'>,
  organizationId: string,
  creds: Pick<GitHubAppCreds, 'appId' | 'privateKey'>,
): GitHubActionsProvider {
  return createBoundGitHubActionsProvider({
    appId: creds.appId,
    privateKey: creds.privateKey,
    authorizeInstallation: installationAuthorizer(prisma, organizationId),
  });
}
