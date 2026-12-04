import { describe, expect, it, vi } from 'vitest';
import { createBoundGitHubProvider } from '../src/github.js';

describe('GitHubProvider with a delegated token minter', () => {
  it('mints through the delegate after the installation check, with the request scope', async () => {
    const calls: string[] = [];
    const mint = vi.fn(async () => {
      calls.push('mint');
      return 'ghs_delegated';
    });
    const p = createBoundGitHubProvider({
      appId: 'unused',
      privateKey: '',
      mintInstallationToken: mint,
      authorizeInstallation: async () => {
        calls.push('authorize');
      },
    });
    const token = await p.getInstallationToken('42', {
      repoId: '1234',
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    expect(token).toBe('ghs_delegated');
    expect(calls).toEqual(['authorize', 'mint']);
    expect(mint).toHaveBeenCalledWith({
      installationId: '42',
      repositoryIds: [1234],
      repositoryNames: undefined,
      permissions: { contents: 'write', pull_requests: 'write' },
    });
  });

  it('does not mint when the installation check refuses', async () => {
    const mint = vi.fn(async () => 'x');
    const p = createBoundGitHubProvider({
      appId: 'unused',
      privateKey: '',
      mintInstallationToken: mint,
      authorizeInstallation: async () => {
        throw new Error('not bound');
      },
    });
    await expect(p.getInstallationToken('42', { repoFullName: 'acme/app' })).rejects.toThrow(
      /not bound/,
    );
    expect(mint).not.toHaveBeenCalled();
  });

  it('needs a private key or a minter', () => {
    expect(() =>
      createBoundGitHubProvider({
        appId: 'x',
        privateKey: '',
        authorizeInstallation: async () => {},
      }),
    ).toThrow(/private key or mintInstallationToken/);
  });
});
