import { describe, expect, it } from 'vitest';
import {
  clampResources,
  imageAllowed,
  imageRepository,
  parseImagePrefixes,
  qualifyImageRef,
} from '../src/sandbox-limits.js';

describe('clampResources', () => {
  it('lowers requests above the ceilings and reports each one', () => {
    const r = clampResources(
      { cpu: 64, memoryMb: 524288, pids: 1_000_000, timeoutMs: 86_400_000 },
      {
        maxCpu: 2,
        maxMemoryMb: 2048,
        maxPids: 1024,
        maxTimeoutMs: 7_200_000,
      },
    );
    expect(r.resources).toEqual({ cpu: 2, memoryMb: 2048, pids: 1024, timeoutMs: 7_200_000 });
    expect(r.clamped).toEqual([
      'cpu 64 -> 2',
      'memoryMb 524288 -> 2048',
      'pids 1000000 -> 1024',
      'timeoutMs 86400000 -> 7200000',
    ]);
  });
  it('leaves requests within the ceilings alone and fills unset pids / timeout', () => {
    expect(
      clampResources({ cpu: 1, memoryMb: 512 }, { maxCpu: 2, maxPids: 256, maxTimeoutMs: 1000 }),
    ).toEqual({
      resources: { cpu: 1, memoryMb: 512, pids: 256, timeoutMs: 1000 },
      clamped: [],
    });
    expect(clampResources(undefined, {})).toEqual({ resources: {}, clamped: [] });
  });
});

describe('image registry allowlist', () => {
  it('qualifies references the way Docker resolves them', () => {
    expect(qualifyImageRef('node:22')).toBe('docker.io/library/node:22');
    expect(qualifyImageRef('org/app:1')).toBe('docker.io/org/app:1');
    expect(qualifyImageRef('ghcr.io/mergecrew/x:1')).toBe('ghcr.io/mergecrew/x:1');
    expect(qualifyImageRef('localhost/x')).toBe('localhost/x');
    expect(qualifyImageRef('localhost:5000/x')).toBe('localhost:5000/x');
  });
  it('parses prefixes; `*` allows any image', () => {
    expect(
      parseImagePrefixes('docker.io/library/, ghcr.io/mergecrew ,registry.example.com'),
    ).toEqual(['docker.io/library/', 'ghcr.io/mergecrew/', 'registry.example.com/']);
    expect(parseImagePrefixes('library')).toEqual(['library/']);
    expect(parseImagePrefixes('*')).toBeNull();
    expect(parseImagePrefixes('')).toEqual([]);
  });
  it('matches whole path segments', () => {
    const p = parseImagePrefixes('docker.io/library/,ghcr.io/mergecrew/');
    expect(imageAllowed('node:22', p)).toBe(true);
    expect(imageAllowed('ghcr.io/mergecrew/runner-node:22', p)).toBe(true);
    expect(imageAllowed('ghcr.io/mergecrew-x/runner', p)).toBe(false);
    expect(imageAllowed('someone/node', p)).toBe(false);
    expect(imageAllowed('127.0.0.1:6379/x', p)).toBe(false);
    expect(imageAllowed('anything', null)).toBe(true);
    expect(imageAllowed('node:22', [])).toBe(false);
  });
  it('normalises Docker Hub spellings like Docker does', () => {
    expect(qualifyImageRef('docker.io/node:22')).toBe('docker.io/library/node:22');
    expect(qualifyImageRef('index.docker.io/acme/ci')).toBe('docker.io/acme/ci');
    expect(qualifyImageRef('GHCR.IO/mergecrew/x')).toBe('ghcr.io/mergecrew/x');
    expect(parseImagePrefixes('docker.io/')).toEqual(['docker.io/']);
    expect(parseImagePrefixes('acme/ci')).toEqual(['docker.io/acme/ci/']);
    const p = parseImagePrefixes('docker.io/library/');
    expect(imageAllowed('docker.io/node:22', p)).toBe(true);
    expect(imageAllowed('index.docker.io/library/node', p)).toBe(true);
  });
  it('compares the repository only, never the tag or digest', () => {
    const digest = '@sha256:' + 'a'.repeat(64);
    expect(imageRepository('docker.io/library/node:22' + digest)).toBe('docker.io/library/node');
    expect(imageRepository('localhost:5000/team/app:1')).toBe('localhost:5000/team/app');
    expect(imageRepository('localhost:5000/team/app')).toBe('localhost:5000/team/app');

    const p = parseImagePrefixes('docker.io/library/,ghcr.io/mergecrew/,ghcr.io/acme/base');
    // Allowed repositories, with any tag or digest.
    for (const ref of [
      'node:22' + digest,
      'node' + digest,
      'ghcr.io/mergecrew/runner-node:22' + digest,
      'ghcr.io/acme/base',
      'ghcr.io/acme/base:2',
      'ghcr.io/acme/base' + digest,
    ]) {
      expect([ref, imageAllowed(ref, p)]).toEqual([ref, true]);
    }
    // Other repositories, whatever the tag or digest says.
    for (const ref of [
      'ghcr.io/acme/base-evil:1',
      'ghcr.io/acme/basement',
      'ghcr.io/acme/other' + digest,
      'evil.example/ghcr.io/mergecrew/x:1',
      'localhost:5000/ghcr.io/mergecrew/x',
      'ghcr.io:443/mergecrew/x',
      'evil.example/library/node:22',
      'acme/node:docker.io',
      'mergecrew/runner-node:ghcr.io' + digest,
    ]) {
      expect([ref, imageAllowed(ref, p)]).toEqual([ref, false]);
    }
  });
});
