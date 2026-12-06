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

const SHARED_PROVIDERS_MAX = 1_000;
const sharedProviders = new WeakMap<object, Map<string, GitHubProvider>>();

/**
 * Like {@link githubProviderForOrg}, but one provider per org is kept and
 * reused, so the GitHub App auth's installation-token cache survives
 * across requests instead of minting a token on every page load. The
 * org binding check still runs before every token use.
 *
 * For the API's own short-lived reads (PR state on the changeset and run
 * pages). A cached token can be close to expiry, so never hand one to
 * another process (the runner): use `githubProviderForOrg` there.
 */
export function sharedGithubProviderForOrg(
  prisma: Pick<PrismaService, 'withTenant'>,
  organizationId: string,
  creds: GitHubAppCreds,
): GitHubProvider {
  let byOrg = sharedProviders.get(prisma);
  if (!byOrg) {
    byOrg = new Map();
    sharedProviders.set(prisma, byOrg);
  }
  // App credentials come from the environment, so they only change on a
  // restart; the App id and host are enough to tell them apart.
  const key = `${organizationId}\u0000${creds.appId}\u0000${creds.baseUrl ?? ''}`;
  let provider = byOrg.get(key);
  if (!provider) {
    if (byOrg.size >= SHARED_PROVIDERS_MAX) byOrg.clear();
    provider = githubProviderForOrg(prisma, organizationId, creds);
    byOrg.set(key, provider);
  }
  return provider;
}
