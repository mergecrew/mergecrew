import { afterEach, describe, expect, it, vi } from 'vitest';

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
  return import('../src/docker-driver-constants.js');
}

describe('sandbox uid/gid', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to 1001:1001', async () => {
    const c = await load({ RUNNER_SANDBOX_UID: '', RUNNER_SANDBOX_GID: '' });
    expect([c.SANDBOX_UID, c.SANDBOX_GID]).toEqual(['1001', '1001']);
  });

  it('follows RUNNER_SANDBOX_UID, with the gid defaulting to it', async () => {
    const c = await load({ RUNNER_SANDBOX_UID: '1000', RUNNER_SANDBOX_GID: '' });
    expect([c.SANDBOX_UID, c.SANDBOX_GID]).toEqual(['1000', '1000']);
  });

  it.each(['0', 'root', '-1', '1000:1000'])('rejects %s', async (uid) => {
    await expect(load({ RUNNER_SANDBOX_UID: uid })).rejects.toThrow(/non-root numeric id/);
  });
});
