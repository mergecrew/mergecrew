/**
 * Shared constants used by docker-driver.ts + workspace-prep.ts.
 * Lives in its own file so workspace-prep can import them without
 * pulling docker-driver's execa dependency into the test surface for
 * pure-fs helpers.
 */

export const CONTAINER_WORKSPACE = '/workspace';
/**
 * uid:gid of the stock runner images' `mergecrew` user. Kubernetes and
 * Fargate sandboxes run as it, and so does a docker sandbox started by a
 * supervisor running as root (which chowns the workspace to it first).
 */
export const SANDBOX_UID = '1001';
export const SANDBOX_GID = '1001';

/**
 * uid:gid a docker sandbox runs as. The bind-mounted workspace must be
 * owned by it, and a supervisor that isn't root can't chown files to
 * another uid, so a non-root supervisor runs its sandboxes as its own
 * uid:gid (10003 in docker-compose.prod.yml). A root supervisor uses
 * SANDBOX_UID:SANDBOX_GID.
 */
export function dockerSandboxIds(
  ids: { uid?: number; gid?: number } = {
    uid: process.getuid?.(),
    gid: process.getgid?.(),
  },
): { uid: string; gid: string } {
  const { uid, gid } = ids;
  if (typeof uid === 'number' && uid > 0 && typeof gid === 'number' && gid > 0) {
    return { uid: String(uid), gid: String(gid) };
  }
  return { uid: SANDBOX_UID, gid: SANDBOX_GID };
}
