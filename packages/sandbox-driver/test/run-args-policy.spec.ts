import { describe, expect, it } from 'vitest';
import {
  assertSafeRunArgs,
  isInsideRoot,
  isValidImageRef,
  SandboxPolicyError,
} from '../src/run-args-policy.js';
import { DockerDriver } from '../src/docker-driver.js';

const policy = {
  allowedMountRoots: ['/var/mergecrew/work/run-1', '/var/mergecrew/cache'],
  allowedNetworks: ['none'],
};

function baseArgs(): string[] {
  return new DockerDriver({ allowedMountRoots: [] }).buildCreateArgs(
    'mergecrew-run-1-abcd1234',
    'node:22',
    {
      runId: 'run-1',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: '/var/mergecrew/work/run-1',
      cacheMounts: [
        { hostPath: '/var/mergecrew/cache/o/p/npm', containerPath: '/home/mergecrew/.npm' },
      ],
    },
  );
}

function withFlags(...flags: string[]): string[] {
  const args = baseArgs();
  const image = args.indexOf('node:22');
  return [...args.slice(0, image), ...flags, ...args.slice(image)];
}

describe('assertSafeRunArgs', () => {
  it('accepts what DockerDriver.buildCreateArgs produces', () => {
    expect(() => assertSafeRunArgs(baseArgs(), policy)).not.toThrow();
  });

  it.each([
    [['--privileged']],
    [['--cap-add', 'SYS_ADMIN']],
    [['--device', '/dev/sda']],
    [['--pid', 'host']],
    [['--ipc', 'host']],
    [['--userns', 'host']],
    [['--mount', 'type=bind,src=/,dst=/h']],
    [['-p', '2375:2375']],
    [['--network=host']],
  ])('refuses %j', (flags) => {
    expect(() => assertSafeRunArgs(withFlags(...flags), policy)).toThrow(SandboxPolicyError);
  });

  it('refuses host or container networking and a second --network', () => {
    for (const net of ['host', 'bridge', 'container:mergecrew-api']) {
      const args = baseArgs();
      args[args.indexOf('--network') + 1] = net;
      expect(() => assertSafeRunArgs(args, policy)).toThrow(/network not allowed/);
    }
    expect(() => assertSafeRunArgs(withFlags('--network', 'none'), policy)).toThrow(/twice/);
    expect(() =>
      assertSafeRunArgs(withFlags(), { ...policy, allowedNetworks: ['none', 'mergecrew-egress'] }),
    ).not.toThrow();
  });

  it('refuses bind mounts outside the allowed roots or with traversal', () => {
    for (const src of [
      '/',
      '/etc',
      '/var/run/docker.sock',
      '/var/mergecrew/work/run-2',
      '/var/mergecrew/cache/../work',
      'relative/dir',
    ]) {
      expect(() => assertSafeRunArgs(withFlags('--volume', `${src}:/x:rw`), policy)).toThrow(
        SandboxPolicyError,
      );
    }
    expect(() =>
      assertSafeRunArgs(withFlags('--volume', '/var/mergecrew/cache/o:/x'), policy),
    ).not.toThrow();
    expect(() =>
      assertSafeRunArgs(withFlags('--volume', '/var/mergecrew/cache/o:/'), policy),
    ).toThrow(/target/);
    expect(() =>
      assertSafeRunArgs(withFlags('--volume', '/var/mergecrew/cache/o:/x:z'), policy),
    ).toThrow(/mode/);
  });

  it('refuses a root or missing user, and missing hardening flags', () => {
    const swap = (flag: string, value: string) => {
      const args = baseArgs();
      args[args.indexOf(flag) + 1] = value;
      return args;
    };
    expect(() => assertSafeRunArgs(swap('--user', '0:0'), policy)).toThrow(/--user/);
    expect(() => assertSafeRunArgs(swap('--user', 'root'), policy)).toThrow(/--user/);
    expect(() => assertSafeRunArgs(swap('--security-opt', 'seccomp=unconfined'), policy)).toThrow(
      /security option/,
    );
    expect(() => assertSafeRunArgs(swap('--cap-drop', 'NET_RAW'), policy)).toThrow(/cap-drop ALL/);
    expect(() =>
      assertSafeRunArgs(
        baseArgs().filter((a) => a !== '--read-only'),
        policy,
      ),
    ).toThrow(/read-only/);
  });

  it('only accepts a `docker create` argv', () => {
    expect(() => assertSafeRunArgs(['run', ...baseArgs().slice(1)], policy)).toThrow(
      /docker create/,
    );
    expect(() => assertSafeRunArgs(withFlags('-d'), policy)).toThrow(/flag not allowed/);
    expect(() => assertSafeRunArgs(withFlags('--detach'), policy)).toThrow(/flag not allowed/);
  });

  it('refuses an image that is not a plain reference', () => {
    const args = baseArgs();
    args[args.indexOf('node:22')] = '--privileged';
    expect(() => assertSafeRunArgs(args, policy)).toThrow(SandboxPolicyError);
  });
});

describe('isValidImageRef', () => {
  it.each([
    'node:22',
    'node:22-bookworm-slim',
    'ghcr.io/mergecrew/runner-node:20',
    'registry.example.com:5000/team/app:1.2.3',
    'library/ubuntu@sha256:' + 'a'.repeat(64),
    'ghcr.io/mergecrew/runner-node:20@sha256:' + 'b'.repeat(64),
    'mergecrew-devcontainer/org:abc123',
  ])('accepts %s', (ref) => expect(isValidImageRef(ref)).toBe(true));

  it.each([
    '',
    '--privileged',
    '-v',
    'UPPER/case',
    'a b',
    'node:22 --rm',
    'node:22\n',
    'x@sha256:short',
    '../x',
  ])('rejects %j', (ref) => expect(isValidImageRef(ref)).toBe(false));
});

describe('isInsideRoot', () => {
  it('compares normalised paths', () => {
    expect(isInsideRoot('/a/b', '/a')).toBe(true);
    expect(isInsideRoot('/a', '/a')).toBe(true);
    expect(isInsideRoot('/ab', '/a')).toBe(false);
    expect(isInsideRoot('/a/../b', '/a')).toBe(false);
  });
});
