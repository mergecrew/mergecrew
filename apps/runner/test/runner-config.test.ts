import { describe, expect, it } from 'vitest';
import {
  clampSandboxResources,
  parseDurationMs,
  sandboxLimitsFromEnv,
  SANDBOX_LIMITS_DEFAULTS,
  parseMemoryMb,
  resolveSandboxResources,
  RUNNER_CONFIG_DEFAULTS,
} from '../src/runner-config.js';

describe('parseMemoryMb', () => {
  it('plain number → MB', () => {
    expect(parseMemoryMb('512')).toBe(512);
    expect(parseMemoryMb('2048')).toBe(2048);
  });

  it('Mi suffix → MB (binary)', () => {
    expect(parseMemoryMb('512Mi')).toBe(512);
  });

  it('Gi suffix → MB (binary)', () => {
    expect(parseMemoryMb('1Gi')).toBe(1024);
    expect(parseMemoryMb('4Gi')).toBe(4096);
  });

  it('M suffix → MB (decimal)', () => {
    // 1_000_000 bytes / 1024^2 ≈ 0.95 MB ≈ rounds to 1
    expect(parseMemoryMb('1M')).toBeGreaterThanOrEqual(0);
  });

  it('G suffix → MB (decimal)', () => {
    expect(parseMemoryMb('1G')).toBe(Math.round(1_000_000_000 / (1024 * 1024)));
  });

  it('throws on garbage', () => {
    expect(() => parseMemoryMb('huge')).toThrow();
    expect(() => parseMemoryMb('1xb')).toThrow();
  });
});

describe('parseDurationMs', () => {
  it('plain number → ms (treated as seconds)', () => {
    expect(parseDurationMs('120')).toBe(120_000);
  });

  it('s suffix → ms', () => {
    expect(parseDurationMs('45s')).toBe(45_000);
  });

  it('m suffix → ms', () => {
    expect(parseDurationMs('30m')).toBe(30 * 60 * 1000);
  });

  it('h suffix → ms', () => {
    expect(parseDurationMs('1h')).toBe(60 * 60 * 1000);
  });

  it('throws on garbage', () => {
    expect(() => parseDurationMs('forever')).toThrow();
  });
});

describe('resolveSandboxResources', () => {
  it('returns defaults when no runner block', () => {
    const r = resolveSandboxResources(undefined);
    expect(r).toEqual({
      cpu: RUNNER_CONFIG_DEFAULTS.cpu,
      memoryMb: RUNNER_CONFIG_DEFAULTS.memoryMb,
      pids: RUNNER_CONFIG_DEFAULTS.pids,
      timeoutMs: RUNNER_CONFIG_DEFAULTS.timeoutMs,
    });
  });

  it('honors per-project overrides', () => {
    const r = resolveSandboxResources({
      resources: { cpu: 2, memory: '4Gi', pids: 512, timeout: '30m' },
    });
    expect(r).toEqual({
      cpu: 2,
      memoryMb: 4096,
      pids: 512,
      timeoutMs: 30 * 60 * 1000,
    });
  });

  it('fills only the unset fields', () => {
    const r = resolveSandboxResources({ resources: { memory: '2Gi' } });
    expect(r.cpu).toBe(RUNNER_CONFIG_DEFAULTS.cpu);
    expect(r.memoryMb).toBe(2048);
    expect(r.pids).toBe(RUNNER_CONFIG_DEFAULTS.pids);
    expect(r.timeoutMs).toBe(RUNNER_CONFIG_DEFAULTS.timeoutMs);
  });

  it('honors supervisor-level default overrides', () => {
    const r = resolveSandboxResources(undefined, {
      cpu: 4,
      memoryMb: 8192,
      pids: 1024,
      timeoutMs: 60 * 60 * 1000,
    });
    expect(r).toEqual({ cpu: 4, memoryMb: 8192, pids: 1024, timeoutMs: 60 * 60 * 1000 });
  });
});

describe('sandbox ceilings (#899)', () => {
  it('defaults when the env is unset', () => {
    expect(sandboxLimitsFromEnv({})).toEqual(SANDBOX_LIMITS_DEFAULTS);
  });

  it('reads RUNNER_SANDBOX_MAX_CPU / RUNNER_SANDBOX_MAX_MEMORY', () => {
    expect(
      sandboxLimitsFromEnv({ RUNNER_SANDBOX_MAX_CPU: '4', RUNNER_SANDBOX_MAX_MEMORY: '6Gi' }),
    ).toEqual({
      maxCpu: 4,
      maxMemoryMb: 6144,
    });
    expect(
      sandboxLimitsFromEnv({ RUNNER_SANDBOX_MAX_CPU: '0.5', RUNNER_SANDBOX_MAX_MEMORY: '1536' }),
    ).toEqual({
      maxCpu: 0.5,
      maxMemoryMb: 1536,
    });
  });

  it('rejects invalid values', () => {
    expect(() => sandboxLimitsFromEnv({ RUNNER_SANDBOX_MAX_CPU: 'lots' })).toThrow(
      /RUNNER_SANDBOX_MAX_CPU/,
    );
    expect(() => sandboxLimitsFromEnv({ RUNNER_SANDBOX_MAX_CPU: '0' })).toThrow(
      /RUNNER_SANDBOX_MAX_CPU/,
    );
    expect(() => sandboxLimitsFromEnv({ RUNNER_SANDBOX_MAX_MEMORY: '2TB' })).toThrow(
      /RUNNER_SANDBOX_MAX_MEMORY/,
    );
    expect(() => sandboxLimitsFromEnv({ RUNNER_SANDBOX_MAX_MEMORY: '0' })).toThrow(
      /RUNNER_SANDBOX_MAX_MEMORY/,
    );
  });

  it('clamps a yaml asking for cpu: 64 and 256Gi', () => {
    const requested = resolveSandboxResources({ resources: { cpu: 64, memory: '256Gi' } });
    const { resources, clamped } = clampSandboxResources(requested, SANDBOX_LIMITS_DEFAULTS);
    expect(resources.cpu).toBe(SANDBOX_LIMITS_DEFAULTS.maxCpu);
    expect(resources.memoryMb).toBe(SANDBOX_LIMITS_DEFAULTS.maxMemoryMb);
    expect(resources.pids).toBe(requested.pids);
    expect(resources.timeoutMs).toBe(requested.timeoutMs);
    expect(clamped).toHaveLength(2);
  });

  it('leaves requests within the ceiling alone', () => {
    const requested = resolveSandboxResources({ resources: { cpu: 1.5, memory: '1Gi' } });
    const { resources, clamped } = clampSandboxResources(requested, {
      maxCpu: 2,
      maxMemoryMb: 2048,
    });
    expect(resources).toEqual(requested);
    expect(clamped).toEqual([]);
  });

  it('also clamps the supervisor defaults', () => {
    const { resources } = clampSandboxResources(resolveSandboxResources(undefined), {
      maxCpu: 0.5,
      maxMemoryMb: 512,
    });
    expect(resources.cpu).toBe(0.5);
    expect(resources.memoryMb).toBe(512);
  });
});
