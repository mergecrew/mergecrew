import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Startup checks for the `docker` driver. Each returns a problem with
 * the fix to show the operator, or null. They catch the setup mistakes
 * that otherwise only surface as a failed step much later: a workspace
 * the host's Docker daemon can't see, or a Docker socket the agent's
 * user can't open.
 */

export interface PreflightProblem {
  problem: string;
  fix: string;
}

const DEFAULT_SOCKET = '/var/run/docker.sock';

/** The workspace root exists (or can be created) and the agent can write to it. */
export async function checkWorkspaceRoot(root: string): Promise<PreflightProblem | null> {
  try {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.access(root, fsConstants.W_OK | fsConstants.X_OK);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? String(err);
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    return {
      problem: `can't write to the workspace directory ${root} (${code})`,
      fix: `create it on the host for the runner's user: sudo install -d -o ${uid} -g ${gid} ${root}`,
    };
  }
}

/**
 * Mount points from `/proc/self/mountinfo` (field 5, with the kernel's
 * octal escapes for spaces and the like undone).
 */
export function parseMountPoints(mountinfo: string): string[] {
  const out: string[] = [];
  for (const line of mountinfo.split('\n')) {
    const fields = line.split(' ');
    const mp = fields[4];
    if (!mp) continue;
    out.push(
      mp.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8))),
    );
  }
  return out;
}

/**
 * In a container, the workspace root must sit on a mount from the host:
 * the sandbox containers are created by the host's Docker daemon, which
 * bind-mounts the host path with the same name. A root that lives only
 * in the agent container's own filesystem shows up empty in the sandbox.
 */
export function checkHostMount(root: string, mountinfo: string): PreflightProblem | null {
  const resolved = path.resolve(root);
  let best = '';
  for (const mp of parseMountPoints(mountinfo)) {
    const inside = mp === '/' || resolved === mp || resolved.startsWith(`${mp}/`);
    if (inside && mp.length > best.length) best = mp;
  }
  if (best && best !== '/') return null;
  return {
    problem: `the workspace directory ${resolved} isn't mounted from the host, so sandboxes would see an empty checkout`,
    fix: `mount it at the same path: -v ${resolved}:${resolved}`,
  };
}

/** The Docker socket the CLI will use exists and the agent can open it. */
export async function checkDockerSocket(env: NodeJS.ProcessEnv): Promise<PreflightProblem | null> {
  const host = env.DOCKER_HOST?.trim();
  if (host && !host.startsWith('unix://')) return null; // tcp:// or ssh://: nothing local to check
  const socket = host ? host.slice('unix://'.length) : DEFAULT_SOCKET;
  try {
    await fs.access(socket, fsConstants.R_OK | fsConstants.W_OK);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        problem: `no Docker socket at ${socket}`,
        fix: `mount the host's socket: -v /var/run/docker.sock:${socket}`,
      };
    }
    return {
      problem: `the runner's user can't open the Docker socket ${socket} (${code ?? String(err)})`,
      fix: `add the socket's group to the container: --group-add "$(stat -c %g /var/run/docker.sock)"`,
    };
  }
}

/** All `docker`-driver checks. `mountinfo` is null outside a container. */
export async function dockerPreflight(opts: {
  workspaceRoot: string;
  env: NodeJS.ProcessEnv;
  mountinfo: string | null;
}): Promise<PreflightProblem[]> {
  const problems = [
    await checkDockerSocket(opts.env),
    await checkWorkspaceRoot(opts.workspaceRoot),
    opts.mountinfo === null ? null : checkHostMount(opts.workspaceRoot, opts.mountinfo),
  ];
  return problems.filter((p): p is PreflightProblem => p !== null);
}

/** `/proc/self/mountinfo` when the agent runs in a Docker container, else null. */
export async function containerMountinfo(): Promise<string | null> {
  try {
    await fs.access('/.dockerenv');
  } catch {
    return null;
  }
  return fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => null);
}
