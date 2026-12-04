import type { RunnerConfig, RunnerResources } from '@mergecrew/domain';
import type { SandboxResources } from '@mergecrew/sandbox-driver';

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
  maxCpu: 2,
  maxMemoryMb: 2048,
};

/** Parse the sandbox ceilings from env. Throws on an invalid value so the runner fails at startup. */
export function sandboxLimitsFromEnv(env: NodeJS.ProcessEnv): SandboxLimits {
  const limits = { ...SANDBOX_LIMITS_DEFAULTS };
  const cpuRaw = env.RUNNER_SANDBOX_MAX_CPU?.trim();
  if (cpuRaw) {
    const cpu = Number(cpuRaw);
    if (!Number.isFinite(cpu) || cpu <= 0) {
      throw new Error(`RUNNER_SANDBOX_MAX_CPU must be a positive number, got "${cpuRaw}"`);
    }
    limits.maxCpu = cpu;
  }
  const memRaw = env.RUNNER_SANDBOX_MAX_MEMORY?.trim();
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
    limits.maxMemoryMb = mem;
  }
  return limits;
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

/**
 * `"512Mi"` → 512, `"1Gi"` → 1024, `"4G"` → 4000, `"2048"` → 2048.
 * Tolerates the formats k8s users already know. Throws on a value the
 * zod schema would normally reject — `resolveSandboxResources` is the
 * second line of defense.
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
