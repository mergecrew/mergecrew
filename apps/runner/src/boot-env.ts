/**
 * Environment handoff from the container entrypoint (see
 * infra/docker/runner-entrypoint.sh).
 *
 * `/proc/<pid>/environ` shows a process's *initial* environment, and any
 * process running as the same uid can read it. Build and test commands
 * that run in the supervisor's process tree (the process sandbox driver)
 * would therefore see every credential the runner was started with,
 * even though the child env itself is scrubbed.
 *
 * The entrypoint starts the runner with a near-empty environment and
 * writes the real one to a private file named by MERGECREW_ENV_FILE.
 * This module, imported first by main.ts, loads that file into
 * `process.env` and deletes it before any other module runs. Values set
 * through `process.env` live in the process heap, not in the initial
 * environment block, so they no longer show up in `/proc/<pid>/environ`.
 *
 * Without MERGECREW_ENV_FILE (local `pnpm dev`, tests) this is a no-op.
 */
import { readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';

export const ENV_FILE_VAR = 'MERGECREW_ENV_FILE';

export interface EnvHandoffResult {
  loaded: number;
  file: string | null;
}

/**
 * Load the handoff file into `env` (keys already present win) and delete
 * the file and its private directory. Throws when the file is named but
 * unreadable or malformed, so the runner doesn't start half-configured.
 */
export function loadEnvHandoff(env: NodeJS.ProcessEnv = process.env): EnvHandoffResult {
  const file = env[ENV_FILE_VAR];
  if (!file) return { loaded: 0, file: null };
  delete env[ENV_FILE_VAR];
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } finally {
    try {
      unlinkSync(file);
    } catch {
      // already gone
    }
    try {
      rmdirSync(path.dirname(file));
    } catch {
      // not empty or not ours
    }
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${ENV_FILE_VAR}: expected a JSON object`);
  }
  let loaded = 0;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string' || key === ENV_FILE_VAR) continue;
    if (env[key] !== undefined) continue;
    env[key] = value;
    loaded += 1;
  }
  return { loaded, file };
}

loadEnvHandoff();
