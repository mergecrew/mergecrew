import { describe, expect, it, vi } from 'vitest';
import { installationAuthorizerForOrg, InstallationNotBoundError } from '@mergecrew/db';
import type { InstallationTokenScope } from '@mergecrew/adapters-vcs';
import { mintTrackerInstallationToken } from '../src/tracker-token.js';

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';

/** Fake withTenant over an in-memory org_github_installations table. */
function fakeWithTenant(bindings: Array<{ organizationId: string; installationId: string }>) {
  return async <T>(orgId: string, fn: (tx: any) => Promise<T>): Promise<T> =>
    fn({
      orgGithubInstallation: {
        findFirst: async ({ where }: any) =>
          bindings.some(
            (b) => b.organizationId === orgId && b.organizationId === where.organizationId && b.installationId === where.installationId,
          )
            ? { id: 'b' }
            : null,
      },
    });
}

/**
 * Stand-in for GitHubProvider.getInstallationToken: runs the
 * `authorizeInstallation` hook first (same contract as the real
 * provider), then records the mint.
 */
function fakeVcs(authorize: (installationId: string) => Promise<void>) {
  const mints: Array<{ installationId: string; scope?: InstallationTokenScope }> = [];
  return {
    mints,
    getInstallationToken: vi.fn(async (installationId: string, scope?: InstallationTokenScope) => {
      await authorize(installationId);
      mints.push({ installationId, scope });
      return 'ghs_scoped';
    }),
  };
}

const connected = { installationId: '187802178', repoId: '1478986803', repoFullName: 'thiagotigaz/claudedvan' };
const bindings = [{ organizationId: ORG_A, installationId: '187802178' }];

describe('mintTrackerInstallationToken', () => {
  it('mints a token scoped to the connected repo and issues for the owning org', async () => {
    const vcs = fakeVcs(installationAuthorizerForOrg(ORG_A, fakeWithTenant(bindings)));
    const r = await mintTrackerInstallationToken({ vcs, trackerRepoFullName: 'ThiagoTigaz/Claudedvan', connectedRepo: connected });
    expect(r).toEqual({ ok: true, token: 'ghs_scoped' });
    expect(vcs.mints).toEqual([
      {
        installationId: '187802178',
        scope: {
          repoId: '1478986803',
          repoFullName: 'thiagotigaz/claudedvan',
          permissions: { issues: 'write', metadata: 'read' },
        },
      },
    ]);
  });

  it('refuses an installation that is not bound to the run org (no token minted)', async () => {
    const vcs = fakeVcs(installationAuthorizerForOrg(ORG_B, fakeWithTenant(bindings)));
    const r = await mintTrackerInstallationToken({ vcs, trackerRepoFullName: connected.repoFullName, connectedRepo: connected });
    expect(r).toMatchObject({ ok: false, reason: 'mint_failed' });
    expect(vcs.mints).toEqual([]);
    await expect(installationAuthorizerForOrg(ORG_B, fakeWithTenant(bindings))('187802178')).rejects.toBeInstanceOf(
      InstallationNotBoundError,
    );
  });

  it('refuses a tracker repo other than the connected repo before minting', async () => {
    const vcs = fakeVcs(installationAuthorizerForOrg(ORG_A, fakeWithTenant(bindings)));
    const r = await mintTrackerInstallationToken({
      vcs,
      trackerRepoFullName: 'someone-else/private-repo',
      connectedRepo: connected,
    });
    expect(r).toMatchObject({ ok: false, reason: 'repo_mismatch' });
    expect(vcs.getInstallationToken).not.toHaveBeenCalled();
  });

  it('refuses when the project has no connected repo', async () => {
    const vcs = fakeVcs(async () => {});
    const r = await mintTrackerInstallationToken({ vcs, trackerRepoFullName: 'a/b', connectedRepo: null });
    expect(r).toMatchObject({ ok: false, reason: 'no_connected_repo' });
    expect(vcs.getInstallationToken).not.toHaveBeenCalled();
  });
});
