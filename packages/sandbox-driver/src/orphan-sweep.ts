/**
 * Pure helpers for `DockerDriver.purgeOrphans()` (#831).
 *
 * The sweep lists candidate containers with `docker ps -aq` (only the
 * container ID, which every Docker / Podman CLI supports) and reads
 * their state from `docker inspect`'s default JSON output. Both are
 * stable across Docker CLI 20.10 and newer; `docker ps --format` does
 * NOT expose a finish time (`{{.FinishedAt}}` is not a `docker ps`
 * field on any version), so the state must come from inspect.
 */

/** Label every sandbox container carries (see DockerDriver.buildRunArgs). */
export const SANDBOX_RUN_LABEL = 'mergecrew.runId';
/** Container-name prefix every sandbox container carries. */
export const SANDBOX_NAME_PREFIX = 'mergecrew-';

/** States the sweep may remove. Everything else (running, paused, restarting, removing) is left alone. */
const FINISHED_STATES = new Set(['exited', 'dead']);

/** The subset of `docker inspect` JSON the sweep reads. */
export interface InspectedContainer {
  id: string;
  /** Without the leading `/` docker adds. */
  name: string;
  status: string;
  running: boolean;
  labels: Record<string, string>;
  /** ms since epoch, or null when absent / the zero time. */
  finishedAt: number | null;
  createdAt: number | null;
}

export type OrphanVerdict =
  | { kind: 'remove'; ageMs: number; running?: boolean }
  | { kind: 'recent' }
  | { kind: 'skip'; reason: 'not_sandbox' | 'not_finished' | 'unknown_age' };

/**
 * Docker reports "never" as `0001-01-01T00:00:00Z`; Podman may use a
 * Go `time.Time` string. Anything before 2000 counts as unset.
 */
function parseDockerTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const ts = Date.parse(value);
  if (!Number.isFinite(ts) || ts < Date.UTC(2000, 0, 1)) return null;
  return ts;
}

/**
 * Parse `docker inspect <id...>` stdout (a JSON array). Returns null when
 * the output is not a JSON array, so the caller can warn instead of
 * silently treating it as "nothing to do".
 */
export function parseInspectOutput(stdout: string): InspectedContainer[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: InspectedContainer[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const c = entry as Record<string, any>;
    const state = (c.State && typeof c.State === 'object' ? c.State : {}) as Record<string, any>;
    const config = (c.Config && typeof c.Config === 'object' ? c.Config : {}) as Record<string, any>;
    const rawLabels = config.Labels && typeof config.Labels === 'object' ? config.Labels : {};
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawLabels)) {
      if (typeof v === 'string') labels[k] = v;
    }
    const id = typeof c.Id === 'string' ? c.Id : '';
    if (!id) continue;
    out.push({
      id,
      name: typeof c.Name === 'string' ? c.Name.replace(/^\//, '') : '',
      status: typeof state.Status === 'string' ? state.Status.toLowerCase() : '',
      running: state.Running === true || state.Paused === true || state.Restarting === true,
      labels,
      finishedAt: parseDockerTime(state.FinishedAt),
      createdAt: parseDockerTime(c.Created),
    });
  }
  return out;
}

/**
 * Decide whether one inspected container is a removable orphan.
 *
 * Safety rules:
 *   - only containers with BOTH the `mergecrew-` name prefix and the
 *     `mergecrew.runId` label (never someone else's container);
 *   - `exited` / `dead` ones, plus `created` ones (a `docker run`
 *     that never started), when they finished (or, if they never ran,
 *     were created) longer than `maxAgeMs` ago;
 *   - running / paused / restarting ones only when `maxRunningAgeMs` is
 *     given and they were created longer ago than that: no step runs
 *     that long, so the supervisor that started them is gone (sandboxes
 *     from before the lifetime bound kept running forever).
 *   - A container whose age can't be determined is kept.
 */
export function classifyOrphan(
  c: InspectedContainer,
  nowMs: number,
  maxAgeMs: number,
  maxRunningAgeMs?: number,
): OrphanVerdict {
  if (!c.name.startsWith(SANDBOX_NAME_PREFIX) || !c.labels[SANDBOX_RUN_LABEL]) {
    return { kind: 'skip', reason: 'not_sandbox' };
  }
  if (c.running) {
    if (maxRunningAgeMs === undefined) return { kind: 'skip', reason: 'not_finished' };
    if (c.createdAt == null) return { kind: 'skip', reason: 'unknown_age' };
    const ageMs = nowMs - c.createdAt;
    return ageMs > maxRunningAgeMs ? { kind: 'remove', ageMs, running: true } : { kind: 'recent' };
  }
  let ts: number | null;
  if (FINISHED_STATES.has(c.status)) {
    ts = c.finishedAt ?? c.createdAt;
  } else if (c.status === 'created') {
    ts = c.createdAt;
  } else {
    return { kind: 'skip', reason: 'not_finished' };
  }
  if (ts == null) return { kind: 'skip', reason: 'unknown_age' };
  const ageMs = nowMs - ts;
  return ageMs > maxAgeMs ? { kind: 'remove', ageMs } : { kind: 'recent' };
}
