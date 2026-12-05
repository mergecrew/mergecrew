/**
 * Settings, from the environment. The sandbox limits are the runner's own
 * variables, parsed by the same functions the runner uses
 * (@mergecrew/sandbox-driver/policy), so the compose file passes one set
 * of values to both services.
 *
 *   DOCKER_POLICY_LISTEN       host:port to listen on        default 0.0.0.0:2375
 *   DOCKER_POLICY_UPSTREAM     where allowed requests go:     default tcp://docker-proxy:2375
 *                              tcp://host:port or unix:///path
 *   DOCKER_POLICY_ALLOW_FROM   comma-separated host names whose addresses
 *                              may connect (empty = any)     default empty
 *   DOCKER_POLICY_SANDBOX_USER uid:gid sandboxes run as      default 1001:1001
 *   RUNNER_WORKSPACE_ROOT, RUNNER_CACHE_ROOT   allowed bind-mount roots
 *   RUNNER_SANDBOX_NETWORK     allowed network besides none (egress proxy)
 *   RUNNER_EGRESS_NETWORK      deprecated; also allowed when set
 *   RUNNER_OCI_RUNTIME         required OCI runtime (unset = daemon default)
 *   RUNNER_DEFAULT_IMAGE, RUNNER_SANDBOX_IMAGE_REGISTRIES   allowed images
 *   RUNNER_SANDBOX_MAX_CPU, RUNNER_SANDBOX_MAX_MEMORY, RUNNER_SANDBOX_MAX_PIDS
 */
import {
  SANDBOX_GID,
  SANDBOX_SETTINGS_DEFAULTS,
  SANDBOX_UID,
  sandboxCacheRootFromEnv,
  sandboxCpuMemoryFromEnv,
  sandboxDefaultImageFromEnv,
  sandboxImagePrefixesFromEnv,
  sandboxMaxPidsFromEnv,
  sandboxNetworksFromEnv,
} from '@mergecrew/sandbox-driver/policy';
import type { CreatePolicy } from './policy.js';

export type Upstream = { host: string; port: number } | { socketPath: string };

export interface ProxyConfig {
  listen: { host: string; port: number };
  upstream: Upstream;
  allowFrom: string[];
  policy: CreatePolicy;
}

/** /dev/shm per sandbox; Docker's own default is 64 MiB. */
export const MAX_SHM_BYTES = 64 * 1024 * 1024;
/**
 * Size of each tmpfs mount (the driver uses 512m for /tmp and the home
 * directory). What a sandbox writes there is also charged to its memory
 * limit.
 */
export const MAX_TMPFS_BYTES = 1024 * 1024 * 1024;
/** Open files per sandbox process. */
export const MAX_NOFILE = 65_536;

function value(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

export function parseUpstream(raw: string): Upstream {
  if (raw.startsWith('unix://')) {
    const socketPath = raw.slice('unix://'.length);
    if (!socketPath.startsWith('/'))
      throw new Error(`DOCKER_POLICY_UPSTREAM: bad socket path "${raw}"`);
    return { socketPath };
  }
  const m = /^tcp:\/\/([A-Za-z0-9.-]+):([0-9]{1,5})$/.exec(raw);
  if (!m)
    throw new Error(`DOCKER_POLICY_UPSTREAM must be tcp://host:port or unix:///path, got "${raw}"`);
  return { host: m[1]!, port: Number(m[2]) };
}

function parseListen(raw: string): { host: string; port: number } {
  const m = /^([0-9.]+|\[[0-9a-fA-F:]+\]):([0-9]{1,5})$/.exec(raw);
  if (!m) throw new Error(`DOCKER_POLICY_LISTEN must be host:port, got "${raw}"`);
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port: Number(m[2]) };
}

export function policyFromEnv(env: NodeJS.ProcessEnv): CreatePolicy {
  const sandboxUser = value(env, 'DOCKER_POLICY_SANDBOX_USER') ?? `${SANDBOX_UID}:${SANDBOX_GID}`;
  if (!/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(sandboxUser)) {
    throw new Error(`DOCKER_POLICY_SANDBOX_USER must be a non-root uid:gid, got "${sandboxUser}"`);
  }
  const roots = [
    value(env, 'RUNNER_WORKSPACE_ROOT') ?? SANDBOX_SETTINGS_DEFAULTS.workspaceRoot,
    sandboxCacheRootFromEnv(env),
  ].map((r) => r.replace(/\/+$/, ''));
  for (const r of roots) {
    if (!r.startsWith('/') || r === '' || r.split('/').includes('..')) {
      throw new Error(`bind-mount roots must be absolute paths other than /, got "${r}"`);
    }
  }
  const { maxCpu, maxMemoryMb } = sandboxCpuMemoryFromEnv(env);
  return {
    sandboxUser,
    bindRoots: roots,
    networks: sandboxNetworksFromEnv(env),
    runtime: value(env, 'RUNNER_OCI_RUNTIME'),
    defaultImage: sandboxDefaultImageFromEnv(env),
    imagePrefixes: sandboxImagePrefixesFromEnv(env),
    maxNanoCpus: Math.round(maxCpu * 1e9),
    maxMemoryBytes: maxMemoryMb * 1024 * 1024,
    maxPids: sandboxMaxPidsFromEnv(env),
    maxShmBytes: MAX_SHM_BYTES,
    maxTmpfsBytes: MAX_TMPFS_BYTES,
    maxNofile: MAX_NOFILE,
  };
}

export function configFromEnv(env: NodeJS.ProcessEnv): ProxyConfig {
  return {
    listen: parseListen(value(env, 'DOCKER_POLICY_LISTEN') ?? '0.0.0.0:2375'),
    upstream: parseUpstream(value(env, 'DOCKER_POLICY_UPSTREAM') ?? 'tcp://docker-proxy:2375'),
    allowFrom: (value(env, 'DOCKER_POLICY_ALLOW_FROM') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    policy: policyFromEnv(env),
  };
}
