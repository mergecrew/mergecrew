import { describe, expect, it } from 'vitest';
import {
  clampResources,
  imageAllowed,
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
});
