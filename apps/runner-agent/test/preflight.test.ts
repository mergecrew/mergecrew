import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkDockerSocket,
  checkHostMount,
  checkWorkspaceRoot,
  parseMountPoints,
} from '../src/preflight.js';
import { EXIT_OK, EXIT_TOKEN_REJECTED, exitCodeFor } from '../src/exit-codes.js';

// /proc/self/mountinfo lines from a container: overlay root, /proc, the
// /etc/hosts file bind, and (when mounted) the workspace root.
const ROOT = '1201 1100 0:52 / / rw,relatime master:1 - overlay overlay rw';
const PROC = '1202 1201 0:55 / /proc rw,nosuid - proc proc rw';
const HOSTS = '1210 1201 254:1 /docker/containers/x/hosts /etc/hosts rw - ext4 /dev/vda1 rw';
const WORK =
  '1211 1201 254:1 /var/lib/mergecrew-runner /var/lib/mergecrew-runner rw - ext4 /dev/vda1 rw';

describe('checkHostMount', () => {
  it('passes when the workspace root is a mount from the host', () => {
    const info = [ROOT, PROC, HOSTS, WORK].join('\n');
    expect(checkHostMount('/var/lib/mergecrew-runner', info)).toBeNull();
  });

  it('passes when a parent directory is mounted', () => {
    const info = [ROOT, '9 1201 254:1 /srv /srv rw - ext4 /dev/vda1 rw'].join('\n');
    expect(checkHostMount('/srv/mergecrew', info)).toBeNull();
  });

  it('flags a workspace root that only exists in the container', () => {
    const p = checkHostMount('/var/lib/mergecrew-runner', [ROOT, PROC, HOSTS].join('\n'));
    expect(p?.fix).toBe(
      'mount it at the same path: -v /var/lib/mergecrew-runner:/var/lib/mergecrew-runner',
    );
  });

  it('does not treat a sibling with a common prefix as the mount', () => {
    const info = [
      ROOT,
      '9 1201 254:1 /var/lib/mergecrew /var/lib/mergecrew rw - ext4 /dev/vda1 rw',
    ].join('\n');
    expect(checkHostMount('/var/lib/mergecrew-runner', info)).not.toBeNull();
  });

  it('undoes octal escapes in mount points', () => {
    expect(parseMountPoints('1 0 0:1 / /mnt/my\\040dir rw - ext4 x rw')).toEqual(['/mnt/my dir']);
  });
});

describe('checkWorkspaceRoot', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-preflight-'));
  });
  afterEach(async () => {
    await fs.chmod(dir, 0o700).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('creates a missing root and passes', async () => {
    const root = path.join(dir, 'work');
    expect(await checkWorkspaceRoot(root)).toBeNull();
    expect((await fs.stat(root)).isDirectory()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('explains how to own an unwritable root', async () => {
    await fs.chmod(dir, 0o500);
    const p = await checkWorkspaceRoot(path.join(dir, 'work'));
    expect(p?.fix).toMatch(
      /^create it on the host for the runner's user: sudo install -d -o \d+ -g \d+ /,
    );
  });
});

describe('checkDockerSocket', () => {
  it('says to mount the socket when it is missing', async () => {
    const p = await checkDockerSocket({ DOCKER_HOST: 'unix:///nonexistent/docker.sock' });
    expect(p?.fix).toContain('-v /var/run/docker.sock:/nonexistent/docker.sock');
  });

  it('skips remote daemons', async () => {
    expect(await checkDockerSocket({ DOCKER_HOST: 'tcp://10.0.0.5:2376' })).toBeNull();
  });
});

describe('exitCodeFor', () => {
  it('exits 4 when every token was rejected', () => {
    expect(exitCodeFor(['rejected'])).toBe(EXIT_TOKEN_REJECTED);
    expect(exitCodeFor(['rejected', 'rejected'])).toBe(EXIT_TOKEN_REJECTED);
    expect(EXIT_TOKEN_REJECTED).toBe(4);
  });

  it('exits 0 when stopped by a signal, even with a rejected token', () => {
    expect(exitCodeFor(['stopped'])).toBe(EXIT_OK);
    expect(exitCodeFor(['rejected', 'stopped'])).toBe(EXIT_OK);
  });

  it('exits 0 when a per-step agent finished its step', () => {
    expect(exitCodeFor(['finished'])).toBe(EXIT_OK);
  });
});
