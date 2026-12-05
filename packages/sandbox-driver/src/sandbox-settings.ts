/**
 * Sandbox settings read from the environment by both the runner (the
 * docker driver) and the Docker API policy proxy (apps/docker-policy-proxy).
 * Both services read the same variables with these defaults and parsers,
 * so the limits the driver applies and the limits the proxy enforces
 * can't drift apart.
 *
 *   RUNNER_WORKSPACE_ROOT            host directory for run workspaces
 *   RUNNER_CACHE_ROOT                host directory for per-project caches
 *   RUNNER_DEFAULT_IMAGE             image used when a project sets none
 *   RUNNER_SANDBOX_IMAGE_REGISTRIES  registries / repository prefixes a
 *                                    project image may come from (`*` = any)
 *   RUNNER_SANDBOX_MAX_CPU           logical CPUs per sandbox
 *   RUNNER_SANDBOX_MAX_MEMORY        memory per sandbox (2Gi, 1536Mi, 2048)
 *   RUNNER_SANDBOX_MAX_PIDS          processes per sandbox
 *   RUNNER_SANDBOX_NETWORK           internal network for sandboxes that use the
 *                                    egress proxy (see egress.ts)
 *   RUNNER_EGRESS_NETWORK            deprecated network for projects with an
 *                                    egress allowlist
 *   RUNNER_OCI_RUNTIME               OCI runtime for sandboxes (runc, runsc, ...)
 *
 * Pure: no I/O, no dependencies, so the proxy can load it on its own.
 */
import { parseImagePrefixes } from './sandbox-limits.js';

export const SANDBOX_SETTINGS_DEFAULTS = {
  workspaceRoot: '/var/mergecrew/work',
  cacheRoot: '/var/mergecrew/cache',
  defaultImage: 'node:20-bookworm-slim',
  imageRegistries: 'docker.io/library/,ghcr.io/mergecrew/',
  maxCpu: 2,
  maxMemory: '2Gi',
  maxPids: 1024,
} as const;

/**
 * `"512Mi"` → 512, `"1Gi"` → 1024, `"4G"` → 4000, `"2048"` → 2048.
 * Tolerates the formats k8s users already know.
 */
export function parseMemoryMb(value: string): number {
  const m = value.trim().match(/^(\d+(?:\.\d+)?)(Mi|Gi|G|M)?$/);
  if (!m) throw new Error(`invalid memory value: ${value}`);
  const n = Number(m[1]);
  switch (m[2]) {
    case undefined:
    case 'Mi':
      return Math.round(n);
    case 'M':
      return Math.round((n * 1_000_000) / (1024 * 1024));
    case 'Gi':
      return Math.round(n * 1024);
    case 'G':
      return Math.round((n * 1_000_000_000) / (1024 * 1024));
    default:
      throw new Error(`invalid memory unit: ${m[2]}`);
  }
}

/** `"30m"` → 1_800_000, `"1h"` → 3_600_000, `"45s"` → 45_000, `"120"` → 120_000. */
export function parseDurationMs(value: string): number {
  const m = value.trim().match(/^(\d+(?:\.\d+)?)(s|m|h)?$/);
  if (!m) throw new Error(`invalid duration value: ${value}`);
  const n = Number(m[1]);
  switch (m[2]) {
    case undefined:
    case 's':
      return Math.round(n * 1000);
    case 'm':
      return Math.round(n * 60 * 1000);
    case 'h':
      return Math.round(n * 60 * 60 * 1000);
    default:
      throw new Error(`invalid duration unit: ${m[2]}`);
  }
}

/** A set, non-blank value, trimmed. */
function value(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v ? v : undefined;
}

/** RUNNER_SANDBOX_MAX_CPU / RUNNER_SANDBOX_MAX_MEMORY. Throws on an invalid value. */
export function sandboxCpuMemoryFromEnv(env: NodeJS.ProcessEnv): {
  maxCpu: number;
  maxMemoryMb: number;
} {
  let maxCpu: number = SANDBOX_SETTINGS_DEFAULTS.maxCpu;
  const cpuRaw = value(env.RUNNER_SANDBOX_MAX_CPU);
  if (cpuRaw) {
    const cpu = Number(cpuRaw);
    if (!Number.isFinite(cpu) || cpu <= 0) {
      throw new Error(`RUNNER_SANDBOX_MAX_CPU must be a positive number, got "${cpuRaw}"`);
    }
    maxCpu = cpu;
  }
  let maxMemoryMb = parseMemoryMb(SANDBOX_SETTINGS_DEFAULTS.maxMemory);
  const memRaw = value(env.RUNNER_SANDBOX_MAX_MEMORY);
  if (memRaw) {
    let mem: number;
    try {
      mem = parseMemoryMb(memRaw);
    } catch {
      throw new Error(
        `RUNNER_SANDBOX_MAX_MEMORY must look like 2Gi / 1536Mi / 2048, got "${memRaw}"`,
      );
    }
    if (mem <= 0) throw new Error(`RUNNER_SANDBOX_MAX_MEMORY must be positive, got "${memRaw}"`);
    maxMemoryMb = mem;
  }
  return { maxCpu, maxMemoryMb };
}

/** RUNNER_SANDBOX_MAX_PIDS. Throws on an invalid value. */
export function sandboxMaxPidsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = value(env.RUNNER_SANDBOX_MAX_PIDS) ?? String(SANDBOX_SETTINGS_DEFAULTS.maxPids);
  const pids = Number(raw);
  if (!Number.isInteger(pids) || pids < 16) {
    throw new Error(`RUNNER_SANDBOX_MAX_PIDS must be an integer of at least 16, got "${raw}"`);
  }
  return pids;
}

/** RUNNER_SANDBOX_IMAGE_REGISTRIES as qualified prefixes; null = any registry. */
export function sandboxImagePrefixesFromEnv(env: NodeJS.ProcessEnv): string[] | null {
  const raw =
    value(env.RUNNER_SANDBOX_IMAGE_REGISTRIES) ?? SANDBOX_SETTINGS_DEFAULTS.imageRegistries;
  const prefixes = parseImagePrefixes(raw);
  if (prefixes && prefixes.length === 0) {
    throw new Error('RUNNER_SANDBOX_IMAGE_REGISTRIES must list at least one registry, or `*`');
  }
  return prefixes;
}

/** RUNNER_DEFAULT_IMAGE, or the built-in default. */
export function sandboxDefaultImageFromEnv(env: NodeJS.ProcessEnv): string {
  return value(env.RUNNER_DEFAULT_IMAGE) ?? SANDBOX_SETTINGS_DEFAULTS.defaultImage;
}

/** RUNNER_CACHE_ROOT, or the built-in default. */
export function sandboxCacheRootFromEnv(env: NodeJS.ProcessEnv): string {
  return value(env.RUNNER_CACHE_ROOT) ?? SANDBOX_SETTINGS_DEFAULTS.cacheRoot;
}

/**
 * Networks a sandbox may join: `none`, plus RUNNER_SANDBOX_NETWORK (the
 * internal network behind the egress proxy) and the deprecated
 * RUNNER_EGRESS_NETWORK when set.
 */
export function sandboxNetworksFromEnv(env: NodeJS.ProcessEnv): string[] {
  const out = ['none'];
  for (const key of ['RUNNER_SANDBOX_NETWORK', 'RUNNER_EGRESS_NETWORK'] as const) {
    const n = value(env[key]);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}
