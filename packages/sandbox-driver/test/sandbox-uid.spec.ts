import { describe, expect, it } from 'vitest';
import { SANDBOX_GID, SANDBOX_UID, dockerSandboxIds } from '../src/docker-driver-constants.js';

describe('sandbox uid/gid', () => {
  it('kubernetes / fargate sandboxes use the stock images’ user, 1001:1001', () => {
    expect([SANDBOX_UID, SANDBOX_GID]).toEqual(['1001', '1001']);
  });

  it('a non-root supervisor runs docker sandboxes as its own uid:gid', () => {
    expect(dockerSandboxIds({ uid: 10003, gid: 10003 })).toEqual({ uid: '10003', gid: '10003' });
    expect(dockerSandboxIds({ uid: 501, gid: 20 })).toEqual({ uid: '501', gid: '20' });
  });

  it('a root supervisor (or a platform without uids) uses 1001:1001', () => {
    expect(dockerSandboxIds({ uid: 0, gid: 0 })).toEqual({ uid: '1001', gid: '1001' });
    expect(dockerSandboxIds({ uid: 1000, gid: 0 })).toEqual({ uid: '1001', gid: '1001' });
    expect(dockerSandboxIds({})).toEqual({ uid: '1001', gid: '1001' });
  });

  it('never reads RUNNER_SANDBOX_UID / RUNNER_SANDBOX_GID', () => {
    const before = dockerSandboxIds();
    process.env.RUNNER_SANDBOX_UID = '4242';
    process.env.RUNNER_SANDBOX_GID = '4242';
    try {
      expect(dockerSandboxIds()).toEqual(before);
    } finally {
      delete process.env.RUNNER_SANDBOX_UID;
      delete process.env.RUNNER_SANDBOX_GID;
    }
  });
});
