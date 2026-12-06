const createBoundGitHubProvider = jest.fn((cfg: { authorizeInstallation: unknown }) => ({ cfg }));
jest.mock('@mergecrew/adapters-vcs', () => ({ createBoundGitHubProvider }));
jest.mock('@mergecrew/db', () => ({ isInstallationBoundToOrg: jest.fn() }));

import { githubProviderForOrg, sharedGithubProviderForOrg } from './github-providers';

const creds = { appId: '1', privateKey: 'k' };
const prisma = () => ({ withTenant: jest.fn() }) as any;

beforeEach(() => createBoundGitHubProvider.mockClear());

describe('sharedGithubProviderForOrg', () => {
  it('reuses one bound provider per org, so its token cache survives across requests', () => {
    const p = prisma();
    const a1 = sharedGithubProviderForOrg(p, 'org-a', creds);
    const a2 = sharedGithubProviderForOrg(p, 'org-a', creds);
    const b = sharedGithubProviderForOrg(p, 'org-b', creds);
    expect(a1).toBe(a2);
    expect(b).not.toBe(a1);
    expect(createBoundGitHubProvider).toHaveBeenCalledTimes(2);
    // Still bound: every provider gets the org's installation authorizer.
    for (const [cfg] of createBoundGitHubProvider.mock.calls)
      expect(typeof cfg.authorizeInstallation).toBe('function');
  });

  it('keeps providers per Prisma client and per App', () => {
    const a = sharedGithubProviderForOrg(prisma(), 'org-a', creds);
    expect(sharedGithubProviderForOrg(prisma(), 'org-a', creds)).not.toBe(a);
    const p = prisma();
    expect(sharedGithubProviderForOrg(p, 'org-a', creds)).not.toBe(
      sharedGithubProviderForOrg(p, 'org-a', { ...creds, appId: '2' }),
    );
  });

  it('githubProviderForOrg still builds a fresh provider every time', () => {
    const p = prisma();
    expect(githubProviderForOrg(p, 'org-a', creds)).not.toBe(
      githubProviderForOrg(p, 'org-a', creds),
    );
  });
});
