/**
 * Shared constants used by docker-driver.ts + workspace-prep.ts.
 * Lives in its own file so workspace-prep can import them without
 * pulling docker-driver's execa dependency into the test surface for
 * pure-fs helpers.
 */

export const CONTAINER_WORKSPACE = '/workspace';
/**
 * uid:gid the sandbox process runs as. Defaults to 1001. The bind-mounted
 * workspace must be owned by it, and an unprivileged supervisor cannot
 * chown to another uid, so a supervisor running as `node` (1000) sets
 * RUNNER_SANDBOX_UID / RUNNER_SANDBOX_GID to its own ids.
 */
export const SANDBOX_UID = numericId(process.env.RUNNER_SANDBOX_UID, '1001');
export const SANDBOX_GID = numericId(process.env.RUNNER_SANDBOX_GID, SANDBOX_UID);

function numericId(value: string | undefined, fallback: string): string {
  if (value === undefined || value === '') return fallback;
  if (!/^[1-9]\d{0,9}$/.test(value)) {
    throw new Error(`RUNNER_SANDBOX_UID/GID must be a non-root numeric id, got ${JSON.stringify(value)}`);
  }
  return value;
}
