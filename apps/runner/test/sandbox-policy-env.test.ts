import { describe, expect, it } from 'vitest';
import { sandboxPolicyFromEnv } from '../src/sandbox-policy-env.js';

const GiB = 1024 ** 3;

describe('sandboxPolicyFromEnv', () => {
  it('has safe defaults', () => {
    expect(sandboxPolicyFromEnv({})).toEqual({
      limits: { maxPids: 1024, maxTimeoutMs: 2 * 3600_000 },
      maxLifetimeMs: 6 * 3600_000,
      disk: { maxWorkspaceBytes: 10 * GiB, minFreeBytes: 2 * GiB },
      allowedImagePrefixes: ['docker.io/library/', 'ghcr.io/mergecrew/'],
    });
  });

  it('reads overrides; 0 disables a disk guard; * allows any registry', () => {
    const p = sandboxPolicyFromEnv({
      RUNNER_SANDBOX_MAX_PIDS: '256',
      RUNNER_SANDBOX_MAX_TIMEOUT: '30m',
      RUNNER_SANDBOX_MAX_LIFETIME: '1h',
      RUNNER_SANDBOX_MAX_DISK: '0',
      RUNNER_WORK_MIN_FREE_DISK: '512Mi',
      RUNNER_SANDBOX_IMAGE_REGISTRIES: '*',
    });
    expect(p.limits).toEqual({ maxPids: 256, maxTimeoutMs: 30 * 60_000 });
    expect(p.maxLifetimeMs).toBe(3600_000);
    expect(p.disk).toEqual({ maxWorkspaceBytes: 0, minFreeBytes: 512 * 1024 ** 2 });
    expect(p.allowedImagePrefixes).toBeNull();
  });

  it.each([
    [{ RUNNER_SANDBOX_MAX_PIDS: 'many' }, /RUNNER_SANDBOX_MAX_PIDS/],
    [{ RUNNER_SANDBOX_MAX_PIDS: '4' }, /RUNNER_SANDBOX_MAX_PIDS/],
    [{ RUNNER_SANDBOX_MAX_TIMEOUT: 'forever' }, /RUNNER_SANDBOX_MAX_TIMEOUT/],
    [{ RUNNER_SANDBOX_MAX_LIFETIME: '0' }, /RUNNER_SANDBOX_MAX_LIFETIME/],
    [
      { RUNNER_SANDBOX_MAX_TIMEOUT: '3h', RUNNER_SANDBOX_MAX_LIFETIME: '1h' },
      /at least RUNNER_SANDBOX_MAX_TIMEOUT/,
    ],
    [{ RUNNER_SANDBOX_MAX_DISK: '10TB' }, /RUNNER_SANDBOX_MAX_DISK/],
    [{ RUNNER_SANDBOX_IMAGE_REGISTRIES: ' , ' }, /at least one registry/],
  ])('rejects %j', (env, msg) => {
    expect(() => sandboxPolicyFromEnv(env as NodeJS.ProcessEnv)).toThrow(msg);
  });
});
