/**
 * Operator ceilings for sandbox containers, read from the supervisor's
 * environment and validated at startup (main.ts), so a typo stops the
 * runner instead of failing every step. A project's `runner:` block in
 * mergecrew.yaml can ask for less, never for more.
 *
 *   RUNNER_SANDBOX_MAX_PIDS          processes per sandbox            default 1024
 *   RUNNER_SANDBOX_MAX_TIMEOUT       wall clock per command           default 2h
 *   RUNNER_SANDBOX_MAX_LIFETIME      sandbox container lifetime       default 6h
 *   RUNNER_SANDBOX_MAX_DISK          workspace size per run           default 10Gi (0 = off)
 *   RUNNER_WORK_MIN_FREE_DISK        free space kept on the workspace
 *                                    filesystem while commands run    default 2Gi (0 = off)
 *   RUNNER_SANDBOX_IMAGE_REGISTRIES  registries / repository prefixes
 *                                    a project image may come from    default docker.io/library/,ghcr.io/mergecrew/
 *                                    (`*` = any; RUNNER_DEFAULT_IMAGE is always allowed)
 */
import { parseImagePrefixes, type SandboxLimits } from '@mergecrew/sandbox-driver';
import { parseDurationMs, parseMemoryMb } from './runner-config.js';

export interface SandboxPolicy {
  limits: SandboxLimits;
  maxLifetimeMs: number;
  disk: { maxWorkspaceBytes: number; minFreeBytes: number };
  /** null = any registry. */
  allowedImagePrefixes: string[] | null;
}

export const SANDBOX_POLICY_DEFAULTS = {
  maxPids: 1024,
  maxTimeout: '2h',
  maxLifetime: '6h',
  maxDisk: '10Gi',
  minFreeDisk: '2Gi',
  imageRegistries: 'docker.io/library/,ghcr.io/mergecrew/',
} as const;

function value(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const v = env[key]?.trim();
  return v ? v : fallback;
}

function duration(env: NodeJS.ProcessEnv, key: string, fallback: string): number {
  const raw = value(env, key, fallback);
  let ms: number;
  try {
    ms = parseDurationMs(raw);
  } catch {
    throw new Error(`${key} must look like 90m / 2h / 3600, got "${raw}"`);
  }
  if (!(ms > 0)) throw new Error(`${key} must be positive, got "${raw}"`);
  return ms;
}

/** Size in bytes, `0` disables. Same format as runner.resources.memory (2Gi, 512Mi, plain = MB). */
function size(env: NodeJS.ProcessEnv, key: string, fallback: string): number {
  const raw = value(env, key, fallback);
  if (raw === '0') return 0;
  try {
    return parseMemoryMb(raw) * 1024 * 1024;
  } catch {
    throw new Error(`${key} must look like 10Gi / 512Mi / 0, got "${raw}"`);
  }
}

/** Parse and validate the sandbox policy. Throws on an invalid value. */
export function sandboxPolicyFromEnv(env: NodeJS.ProcessEnv): SandboxPolicy {
  const pidsRaw = value(env, 'RUNNER_SANDBOX_MAX_PIDS', String(SANDBOX_POLICY_DEFAULTS.maxPids));
  const maxPids = Number(pidsRaw);
  if (!Number.isInteger(maxPids) || maxPids < 16) {
    throw new Error(`RUNNER_SANDBOX_MAX_PIDS must be an integer of at least 16, got "${pidsRaw}"`);
  }
  const maxTimeoutMs = duration(
    env,
    'RUNNER_SANDBOX_MAX_TIMEOUT',
    SANDBOX_POLICY_DEFAULTS.maxTimeout,
  );
  const maxLifetimeMs = duration(
    env,
    'RUNNER_SANDBOX_MAX_LIFETIME',
    SANDBOX_POLICY_DEFAULTS.maxLifetime,
  );
  if (maxLifetimeMs < maxTimeoutMs) {
    throw new Error('RUNNER_SANDBOX_MAX_LIFETIME must be at least RUNNER_SANDBOX_MAX_TIMEOUT');
  }
  const registries = value(
    env,
    'RUNNER_SANDBOX_IMAGE_REGISTRIES',
    SANDBOX_POLICY_DEFAULTS.imageRegistries,
  );
  const allowedImagePrefixes = parseImagePrefixes(registries);
  if (allowedImagePrefixes && allowedImagePrefixes.length === 0) {
    throw new Error('RUNNER_SANDBOX_IMAGE_REGISTRIES must list at least one registry, or `*`');
  }
  return {
    limits: { maxPids, maxTimeoutMs },
    maxLifetimeMs,
    disk: {
      maxWorkspaceBytes: size(env, 'RUNNER_SANDBOX_MAX_DISK', SANDBOX_POLICY_DEFAULTS.maxDisk),
      minFreeBytes: size(env, 'RUNNER_WORK_MIN_FREE_DISK', SANDBOX_POLICY_DEFAULTS.minFreeDisk),
    },
    allowedImagePrefixes,
  };
}
