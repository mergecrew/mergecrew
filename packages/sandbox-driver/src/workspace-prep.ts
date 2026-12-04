import { promises as fs } from 'node:fs';
import path from 'node:path';
import { dockerSandboxIds } from './docker-driver-constants.js';
import type { SandboxLogger } from './types.js';

export type ChownLogger = Partial<Pick<SandboxLogger, 'info' | 'warn' | 'error'>>;

/**
 * Recursively chown the workspace to the docker sandbox uid/gid
 * (`dockerSandboxIds`: the supervisor's own ids, or 1001:1001 under a
 * root supervisor). Called by the docker driver before it creates the
 * container, so the bind-mounted workspace is owned by the uid the
 * sandbox process runs as.
 *
 * Best-effort: if the supervisor lacks CAP_CHOWN (common when the
 * supervisor itself runs unprivileged), the chown fails with EPERM
 * and the build inside the sandbox will see EACCES on writes. We
 * warn here so operators can correlate the symptom with the host
 * setup rather than chase a build error.
 *
 * A non-root supervisor (docker-compose.prod.yml) runs its sandboxes as
 * its own uid, so the files it wrote already have the right owner and
 * this only reports files some other uid left behind. See
 * docs/03-infrastructure/22-runner-images.md.
 */
export async function chownWorkspaceForSandbox(
  workspacePath: string,
  logger?: ChownLogger,
): Promise<void> {
  const ids = dockerSandboxIds();
  const uid = Number(ids.uid);
  const gid = Number(ids.gid);
  try {
    await chownTree(workspacePath, uid, gid);
    logger?.info?.({ workspacePath, uid, gid }, 'sandbox workspace ownership set');
  } catch (err: any) {
    const code = err?.code as string | undefined;
    if (code === 'EPERM' || code === 'EACCES') {
      logger?.warn?.(
        { workspacePath, code },
        'cannot chown workspace to sandbox uid — supervisor lacks CAP_CHOWN. Sandbox writes may EACCES. See docs/03-infrastructure/22-runner-images.md.',
      );
      return;
    }
    throw err;
  }
}

async function chownTree(root: string, uid: number, gid: number): Promise<void> {
  // lchown to avoid following symlinks out of the tree.
  await fs.lchown(root, uid, gid);
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const p = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await chownTree(p, uid, gid);
    } else {
      await fs.lchown(p, uid, gid);
    }
  }
}
