/**
 * Settings, from the environment.
 *
 *   RUNNER_EGRESS_PROXY_SECRET             shared with the runner; signs the
 *                                          per-command credentials. Unset:
 *                                          every request is refused (407).
 *   RUNNER_EGRESS_PROXY_PORT               listen port                 default 3128
 *   RUNNER_EGRESS_PROXY_ALLOWED_PORTS      destination ports           default 443,80
 *   RUNNER_EGRESS_PROXY_PRIVATE_HOSTS      host names that may resolve to
 *                                          private addresses (an internal
 *                                          package mirror)             default none
 *   RUNNER_EGRESS_PROXY_HEADER_TIMEOUT_MS  default 5000
 *   RUNNER_EGRESS_PROXY_CONNECT_TIMEOUT_MS default 10000
 *   RUNNER_EGRESS_PROXY_IDLE_TIMEOUT_MS    default 300000
 *   RUNNER_EGRESS_PROXY_MAX_CONNECTIONS    default 1024
 *
 * The allowlist itself comes from each request's credential, not from
 * here: the proxy holds no per-project state.
 */
import { egressProxySecretFromEnv } from '@mergecrew/sandbox-driver/egress';
import { parseHostList, parsePortList } from './allowlist.js';
import { PROXY_DEFAULTS, type ProxyConfig } from './proxy.js';

function value(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v ? v : undefined;
}

function positiveInt(key: string, rawValue: string | undefined, fallback: number): number {
  const raw = value(rawValue);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`${key} must be a positive integer, got "${raw}"`);
  return n;
}

export interface ServiceConfig {
  listenPort: number;
  proxy: ProxyConfig;
}

export function configFromEnv(env: NodeJS.ProcessEnv): ServiceConfig {
  let ports: number[] = [...PROXY_DEFAULTS.ports];
  const rawPorts = value(env.RUNNER_EGRESS_PROXY_ALLOWED_PORTS);
  if (rawPorts) {
    try {
      ports = parsePortList(rawPorts);
    } catch (err) {
      throw new Error(`RUNNER_EGRESS_PROXY_ALLOWED_PORTS: ${(err as Error).message}`, {
        cause: err,
      });
    }
    if (ports.length === 0) throw new Error('RUNNER_EGRESS_PROXY_ALLOWED_PORTS lists no port');
  }
  const listenPort = positiveInt('RUNNER_EGRESS_PROXY_PORT', env.RUNNER_EGRESS_PROXY_PORT, 3128);
  if (listenPort > 65_535) throw new Error(`RUNNER_EGRESS_PROXY_PORT is not a port: ${listenPort}`);
  return {
    listenPort,
    proxy: {
      secret: egressProxySecretFromEnv(env),
      ports,
      privateHosts: parseHostList(value(env.RUNNER_EGRESS_PROXY_PRIVATE_HOSTS)),
      headerTimeoutMs: positiveInt(
        'RUNNER_EGRESS_PROXY_HEADER_TIMEOUT_MS',
        env.RUNNER_EGRESS_PROXY_HEADER_TIMEOUT_MS,
        PROXY_DEFAULTS.headerTimeoutMs,
      ),
      connectTimeoutMs: positiveInt(
        'RUNNER_EGRESS_PROXY_CONNECT_TIMEOUT_MS',
        env.RUNNER_EGRESS_PROXY_CONNECT_TIMEOUT_MS,
        PROXY_DEFAULTS.connectTimeoutMs,
      ),
      idleTimeoutMs: positiveInt(
        'RUNNER_EGRESS_PROXY_IDLE_TIMEOUT_MS',
        env.RUNNER_EGRESS_PROXY_IDLE_TIMEOUT_MS,
        PROXY_DEFAULTS.idleTimeoutMs,
      ),
      maxConnections: positiveInt(
        'RUNNER_EGRESS_PROXY_MAX_CONNECTIONS',
        env.RUNNER_EGRESS_PROXY_MAX_CONNECTIONS,
        PROXY_DEFAULTS.maxConnections,
      ),
    },
  };
}
