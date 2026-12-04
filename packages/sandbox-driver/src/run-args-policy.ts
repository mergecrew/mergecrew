/**
 * Container-create policy for the docker sandbox driver.
 *
 * `DockerDriver.buildCreateArgs` assembles the `docker create` argv from
 * operator settings and tenant-influenced inputs (`runner.image`,
 * `runner.cache.paths`, `runner.egress.allow` in mergecrew.yaml). Before
 * anything reaches the Docker API, `assertSafeRunArgs` re-parses that
 * argv against an allowlist and refuses the create unless it is a
 * locked-down sandbox:
 *
 *   - only known flags; anything else (--privileged, --cap-add,
 *     --device, --pid/--ipc/--uts/--userns, --mount, -p, ...) is refused;
 *   - a non-root numeric --user;
 *   - --read-only, --cap-drop ALL and no-new-privileges present;
 *   - --network is `none` or the operator's egress network;
 *   - every bind-mount source is an absolute, normalised path inside an
 *     allowed root (the step's workspace, the cache root, the workspace
 *     root);
 *   - the image is a plain image reference (no leading `-`).
 *
 * Which registries the image may come from is checked separately
 * (`imageAllowed` in sandbox-limits.ts), before the create and so before
 * Docker pulls anything.
 *
 * This is the driver-side layer. The Docker API proxy in
 * docker-compose.prod.yml independently restricts which API calls the
 * runner can make and which host paths a container create may bind.
 */
import path from 'node:path';

export class SandboxPolicyError extends Error {
  constructor(message: string) {
    super(`sandbox policy: ${message}`);
    this.name = 'SandboxPolicyError';
  }
}

export interface RunArgsPolicy {
  /** Host directories a bind-mount source must live under. */
  allowedMountRoots: string[];
  /** Values accepted for --network. */
  allowedNetworks: string[];
}

/**
 * Name of a sandbox container on a deployment, `mergecrew-<run uuid>-<8
 * hex>` (`DockerDriver.start`). The Docker API proxies only let the
 * runner create and address containers with names of this shape.
 */
export const SANDBOX_NAME_PATTERN =
  /^mergecrew-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{8}$/;

/** Flags that take a value (`--flag value`). */
const VALUE_FLAGS = new Set([
  '--name',
  '--user',
  '--tmpfs',
  '--volume',
  '--workdir',
  '--network',
  '--dns',
  '--cap-drop',
  '--security-opt',
  '--label',
  '--cpus',
  '--memory',
  '--memory-swap',
  '--pids-limit',
  '--ulimit',
  '--runtime',
  '--stop-timeout',
]);
/** Boolean flags. */
const BOOLEAN_FLAGS = new Set(['--read-only', '--rm', '--init']);

/**
 * Docker image reference: optional registry (a dotted host, host:port
 * or `localhost`, as Docker itself decides), one or more lower-case
 * path components, optional tag, optional sha256 digest.
 */
const IMAGE_REF =
  /^(?:(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::[0-9]{1,5})?|[A-Za-z0-9-]+:[0-9]{1,5}|localhost)\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

export function isValidImageRef(ref: string): boolean {
  return ref.length <= 512 && IMAGE_REF.test(ref);
}

export function assertValidImageRef(ref: string): void {
  if (!isValidImageRef(ref)) {
    throw new SandboxPolicyError(`invalid image reference ${JSON.stringify(ref.slice(0, 200))}`);
  }
}

/** True when `child` is `root` or inside it (both absolute, compared after normalisation). */
export function isInsideRoot(child: string, root: string): boolean {
  const rel = path.posix.relative(path.posix.normalize(root), path.posix.normalize(child));
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel));
}

function assertMountSource(src: string, policy: RunArgsPolicy): void {
  if (!path.posix.isAbsolute(src)) {
    throw new SandboxPolicyError(
      `bind-mount source must be an absolute host path: ${JSON.stringify(src)}`,
    );
  }
  const trimmed = src.length > 1 ? src.replace(/\/+$/, '') : src;
  if (src.split('/').includes('..') || path.posix.normalize(trimmed) !== trimmed) {
    throw new SandboxPolicyError(`bind-mount source must be normalised: ${JSON.stringify(src)}`);
  }
  if (
    src === '/' ||
    !policy.allowedMountRoots.some((root) => root !== '/' && isInsideRoot(src, root))
  ) {
    throw new SandboxPolicyError(
      `bind-mount source outside the sandbox roots: ${JSON.stringify(src)}`,
    );
  }
}

/**
 * Validate a `docker create` argv built by `DockerDriver.buildCreateArgs`
 * (`['create', ...flags, image, ...command]`). Throws SandboxPolicyError.
 */
export function assertSafeRunArgs(args: string[], policy: RunArgsPolicy): void {
  if (args[0] !== 'create') throw new SandboxPolicyError('expected a `docker create` argv');
  let i = 1;
  let user: string | undefined;
  let network: string | undefined;
  let readOnly = false;
  let capDropAll = false;
  let noNewPrivileges = false;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) break;
    if (a.includes('=')) {
      throw new SandboxPolicyError(`use "--flag value", not ${JSON.stringify(a)}`);
    }
    if (BOOLEAN_FLAGS.has(a)) {
      if (a === '--read-only') readOnly = true;
      continue;
    }
    if (!VALUE_FLAGS.has(a)) throw new SandboxPolicyError(`flag not allowed: ${a}`);
    const v = args[++i];
    if (v === undefined) throw new SandboxPolicyError(`missing value for ${a}`);
    switch (a) {
      case '--user':
        user = v;
        break;
      case '--network':
        if (network !== undefined) throw new SandboxPolicyError('--network given twice');
        network = v;
        break;
      case '--cap-drop':
        if (v.toUpperCase() === 'ALL') capDropAll = true;
        break;
      case '--security-opt':
        if (v === 'no-new-privileges' || v === 'no-new-privileges:true') noNewPrivileges = true;
        else throw new SandboxPolicyError(`security option not allowed: ${v}`);
        break;
      case '--volume': {
        const parts = v.split(':');
        if (parts.length < 2 || parts.length > 3) {
          throw new SandboxPolicyError(`unexpected volume spec ${JSON.stringify(v)}`);
        }
        assertMountSource(parts[0]!, policy);
        if (!path.posix.isAbsolute(parts[1]!) || parts[1] === '/') {
          throw new SandboxPolicyError(`unexpected volume target ${JSON.stringify(parts[1])}`);
        }
        if (parts[2] !== undefined && parts[2] !== 'ro' && parts[2] !== 'rw') {
          throw new SandboxPolicyError(`unexpected volume mode ${JSON.stringify(parts[2])}`);
        }
        break;
      }
      default:
        break;
    }
  }
  const image = args[i];
  if (image === undefined) throw new SandboxPolicyError('no image');
  assertValidImageRef(image);
  if (!user || !/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(user)) {
    throw new SandboxPolicyError(
      `--user must be a non-root numeric uid:gid, got ${JSON.stringify(user ?? null)}`,
    );
  }
  if (!readOnly) throw new SandboxPolicyError('--read-only is required');
  if (!capDropAll) throw new SandboxPolicyError('--cap-drop ALL is required');
  if (!noNewPrivileges) throw new SandboxPolicyError('no-new-privileges is required');
  if (network === undefined || !policy.allowedNetworks.includes(network)) {
    throw new SandboxPolicyError(`network not allowed: ${JSON.stringify(network ?? null)}`);
  }
}
