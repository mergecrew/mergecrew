import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { SandboxDriver, SandboxHandle } from '@mergecrew/sandbox-driver';

/**
 * Workspace tool-version bootstrap (#568).
 *
 * When the cloned repo contains a `.tool-versions` (asdf/mise format)
 * or `.mise.toml`, run `mise install` in the step's sandbox so the
 * agent's shell skills see the project's pinned Node/Python/Go/Java/
 * Ruby/Rust versions.
 *
 * It runs in every step. mise keeps its installs in its data dir, which
 * on the stock images is in the sandbox's home tmpfs: a new sandbox
 * (one per step) starts without them. Remembering "installed" anywhere
 * else (the workspace outlives the sandbox) would skip the install in
 * later steps and lose the tools, so mise's own state is the only
 * record: `mise install` with everything present is a quick no-op. A
 * project that lists the data dir in `runner.cache.paths`
 * (`~/.local/share/mise`) keeps the installs between steps and runs.
 *
 * Stays a no-op when:
 *  - neither file exists in the workspace root
 *  - mise is not on PATH inside the sandbox (older custom images)
 */

const TOOL_VERSIONS = '.tool-versions';
const MISE_TOML = '.mise.toml';

export interface MaybeRunMiseInstallArgs {
  workspacePath: string;
  driver: SandboxDriver;
  sandbox: SandboxHandle;
  logger: Logger;
  abortSignal?: AbortSignal;
}

export type MiseInstallOutcome =
  | { kind: 'skipped'; reason: 'no_versions_file' | 'mise_not_available' }
  | { kind: 'installed'; durationMs: number }
  | { kind: 'failed'; durationMs: number; exitCode: number; stderr: string };

export async function maybeRunMiseInstall(
  args: MaybeRunMiseInstallArgs,
): Promise<MiseInstallOutcome> {
  const { workspacePath, driver, sandbox, logger, abortSignal } = args;

  const versionsFile = await pickVersionsFile(workspacePath);
  if (!versionsFile) {
    return { kind: 'skipped', reason: 'no_versions_file' };
  }
  // Probe mise. Old / BYO images may not have it; skip silently rather
  // than fail the run — `runner.image` operators are expected to
  // install their own tooling.
  const probe = await driver.exec(sandbox, {
    cmd: 'sh',
    args: ['-c', 'command -v mise >/dev/null 2>&1'],
    signal: abortSignal,
    timeoutMs: 5_000,
  });
  if (probe.exitCode !== 0) {
    logger.info({ workspacePath }, 'mise not available in sandbox image; skipping .tool-versions install');
    return { kind: 'skipped', reason: 'mise_not_available' };
  }

  const t0 = Date.now();
  const result = await driver.exec(sandbox, {
    cmd: 'mise',
    args: ['install'],
    signal: abortSignal,
    timeoutMs: 10 * 60 * 1000,
  });
  const durationMs = Date.now() - t0;
  if (result.exitCode !== 0) {
    logger.warn(
      {
        workspacePath,
        versionsFile,
        durationMs,
        exitCode: result.exitCode,
        stderr: tail(result.stderr, 2000),
      },
      'mise install failed',
    );
    return { kind: 'failed', durationMs, exitCode: result.exitCode, stderr: result.stderr };
  }

  logger.info(
    { workspacePath, versionsFile, durationMs },
    'mise install: ok',
  );
  return { kind: 'installed', durationMs };
}

async function pickVersionsFile(workspacePath: string): Promise<string | null> {
  for (const candidate of [MISE_TOML, TOOL_VERSIONS]) {
    try {
      await fs.access(path.join(workspacePath, candidate));
      return candidate;
    } catch {
      /* not present */
    }
  }
  return null;
}

function tail(s: string, max: number): string {
  return s.length <= max ? s : s.slice(s.length - max);
}
