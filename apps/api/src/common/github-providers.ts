import { createBoundGitHubProvider, type GitHubProvider } from '@mergecrew/adapters-vcs';
import { installationAuthorizer } from './installation-authorizer.js';
import type { PrismaService } from './prisma.service.js';

export interface GitHubAppCreds {
  appId: string;
  privateKey: string;
  clientId?: string;
  clientSecret?: string;
  baseUrl?: string;
}

/**
 * The API's single factory for `GitHubProvider`. Every installation token
 * the returned provider mints is refused (403) unless the installation is
 * bound to `organizationId`, i.e. the org that owns the connected repo
 * row being acted on. `test/github-provider-factory.spec.ts` fails on any
 * construction that bypasses this. (The GitHub Actions deploy adapter's
 * twin lives in `github-actions-provider.ts` so services that don't
 * deploy don't load it.)
 */
export function githubProviderForOrg(
  prisma: Pick<PrismaService, 'withTenant'>,
  organizationId: string,
  creds: GitHubAppCreds,
): GitHubProvider {
  return createBoundGitHubProvider({ ...creds, authorizeInstallation: installationAuthorizer(prisma, organizationId) });
}
