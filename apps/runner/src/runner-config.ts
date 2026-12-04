import type { RunnerConfig, RunnerResources } from '@mergecrew/domain';
import {
  SANDBOX_SETTINGS_DEFAULTS,
  parseDurationMs,
  parseMemoryMb,
  sandboxCpuMemoryFromEnv,
  type SandboxResources,
} from '@mergecrew/sandbox-driver';

// Shared with the Docker API policy proxy (sandbox-settings.ts).
export { parseDurationMs, parseMemoryMb };

/**
 * Defaults applied when `mergecrew.yaml` doesn't pin a value. Kept here
 * (rather than in the zod schema's `.default(...)`) so they remain
 * adjustable per supervisor deploy via env without forcing every project
 * to re-emit its yaml.
 */
export interface RunnerConfigDefaults {
  cpu: number;
  memoryMb: number;
  pids: number;
  timeoutMs: number;
}

export const RUNNER_CONFIG_DEFAULTS: RunnerConfigDefaults = {
  cpu: 1,
  memoryMb: 1024,
  pids: 256,
  timeoutMs: 20 * 60 * 1000,
};

/**
 * Operator ceilings on what a project's `runner.resources` may ask for
 * (#899). `mergecrew.yaml` is tenant-controlled, and container sandboxes
 * run outside the runner's own cgroup (docker-out-of-docker), so without
 * a ceiling one project could reserve the whole host. Requests above
 * the ceiling are clamped, not rejected, so an existing yaml keeps
 * working on a smaller host.
 *
 * Env (runner supervisor):
 *   RUNNER_SANDBOX_MAX_CPU      logical CPUs per sandbox, default 2
 *   RUNNER_SANDBOX_MAX_MEMORY   per sandbox, k8s-style ("2Gi", "1536Mi",
 *                               plain number = MB), default 2Gi
 *
 * The per-sandbox tmpfs mounts (/tmp, /home/mergecrew) are charged to
 * the same memory limit when used. Size the ceilings with
 * RUNNER_CONCURRENCY in mind: up to that many sandboxes run at once.
 */
export interface SandboxLimits {
  maxCpu: number;
  maxMemoryMb: number;
}

export const SANDBOX_LIMITS_DEFAULTS: SandboxLimits = {
  maxCpu: SANDBOX_SETTINGS_DEFAULTS.maxCpu,
  maxMemoryMb: parseMemoryMb(SANDBOX_SETTINGS_DEFAULTS.maxMemory),
};

/**
 * Parse the sandbox ceilings from env. Throws on an invalid value so the
 * runner fails at startup. The Docker API policy proxy parses the same
 * variables with the same function.
 */
export function sandboxLimitsFromEnv(env: NodeJS.ProcessEnv): SandboxLimits {
  return sandboxCpuMemoryFromEnv(env);
}

export interface ClampedSandboxResources {
  resources: SandboxResources;
  /** Human-readable notes for each field that was lowered; empty when nothing was. */
  clamped: string[];
}

/** Lower cpu / memory to the operator ceilings. Pure. */
export function clampSandboxResources(
  resources: SandboxResources,
  limits: SandboxLimits,
): ClampedSandboxResources {
  const clamped: string[] = [];
  const out = { ...resources };
  if (out.cpu != null && out.cpu > limits.maxCpu) {
    clamped.push(`cpu ${out.cpu} -> ${limits.maxCpu}`);
    out.cpu = limits.maxCpu;
  }
  if (out.memoryMb != null && out.memoryMb > limits.maxMemoryMb) {
    clamped.push(`memory ${out.memoryMb}Mi -> ${limits.maxMemoryMb}Mi`);
    out.memoryMb = limits.maxMemoryMb;
  }
  return { resources: out, clamped };
}

/**
 * Translate the project's `runner:` yaml block into the numeric shape
 * the SandboxDriver consumes. Missing fields fall back to
 * `RUNNER_CONFIG_DEFAULTS`. Pure function — no I/O — so the parsing is
 * unit-testable without spinning a runner. Callers apply the operator
 * ceilings with `clampSandboxResources`.
 */
export function resolveSandboxResources(
  runnerCfg: RunnerConfig | undefined,
  defaults: RunnerConfigDefaults = RUNNER_CONFIG_DEFAULTS,
): SandboxResources {
  const r: RunnerResources = runnerCfg?.resources ?? {};
  return {
    cpu: r.cpu ?? defaults.cpu,
    memoryMb: r.memory != null ? parseMemoryMb(r.memory) : defaults.memoryMb,
    pids: r.pids ?? defaults.pids,
    timeoutMs: r.timeout != null ? parseDurationMs(r.timeout) : defaults.timeoutMs,
  };
}
