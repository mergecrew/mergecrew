/**
 * Operator ceilings for sandbox containers, independent of what a
 * project's `runner:` block in mergecrew.yaml asks for. Pure helpers;
 * the docker driver applies them on every `start()`.
 */
import type { SandboxResources } from './types.js';

export interface SandboxLimits {
  /** Logical CPUs per sandbox. */
  maxCpu?: number;
  /** Memory per sandbox, in MB. */
  maxMemoryMb?: number;
  /** Processes per sandbox (`--pids-limit`). */
  maxPids?: number;
  /** Wall clock per command run in the sandbox, in ms. */
  maxTimeoutMs?: number;
}

export interface ClampResult {
  resources: SandboxResources;
  /** One note per lowered field, e.g. `pids 100000 -> 1024`. */
  clamped: string[];
}

/** Lower each requested resource to its ceiling; unset requests get the ceiling for pids / timeout. */
export function clampResources(
  resources: SandboxResources | undefined,
  limits: SandboxLimits,
): ClampResult {
  const out: SandboxResources = { ...(resources ?? {}) };
  const clamped: string[] = [];
  const cap = (
    field: keyof SandboxResources,
    max: number | undefined,
    label: string,
    fillUnset: boolean,
  ) => {
    if (max === undefined || !(max > 0)) return;
    const v = out[field];
    if (v === undefined || !Number.isFinite(v) || v <= 0) {
      if (fillUnset) out[field] = max;
      return;
    }
    if (v > max) {
      clamped.push(`${label} ${v} -> ${max}`);
      out[field] = max;
    }
  };
  cap('cpu', limits.maxCpu, 'cpu', false);
  cap('memoryMb', limits.maxMemoryMb, 'memoryMb', false);
  cap('pids', limits.maxPids, 'pids', true);
  cap('timeoutMs', limits.maxTimeoutMs, 'timeoutMs', true);
  return { resources: out, clamped };
}

/**
 * Fully qualify an image reference the way Docker resolves it:
 * `node:22` → `docker.io/library/node:22`, `org/app` → `docker.io/org/app`,
 * `ghcr.io/x/y:1` unchanged. The first path component is a registry only
 * when it contains `.` or `:`, or is `localhost`.
 */
export function qualifyImageRef(ref: string): string {
  const slash = ref.indexOf('/');
  const first = slash === -1 ? '' : ref.slice(0, slash);
  const hasRegistry =
    slash !== -1 && (first.includes('.') || first.includes(':') || first === 'localhost');
  if (hasRegistry) return first.toLowerCase() + ref.slice(slash);
  return slash === -1 ? `docker.io/library/${ref}` : `docker.io/${ref}`;
}

/**
 * Parse RUNNER_SANDBOX_IMAGE_REGISTRIES: comma-separated registry or
 * repository prefixes (`docker.io/library/`, `ghcr.io/mergecrew/`,
 * `registry.example.com`). `*` allows any image. A bare registry host
 * matches every repository on it.
 */
export function parseImagePrefixes(raw: string | undefined): string[] | null {
  const items = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.includes('*')) return null;
  return items.map((p) => {
    const q = p.includes('/')
      ? qualifyImageRef(p.replace(/\/+$/, '') + '/x').slice(0, -1)
      : `${p.toLowerCase()}/`;
    return q;
  });
}

/** True when `ref` (any form) comes from one of the qualified `prefixes`; `null` prefixes allow everything. */
export function imageAllowed(ref: string, prefixes: string[] | null): boolean {
  if (prefixes === null) return true;
  const q = qualifyImageRef(ref);
  return prefixes.some((p) => q.startsWith(p));
}
