/**
 * Sandbox egress through the runner egress proxy: the settings, the
 * credential the docker driver gives each sandbox command, and the proxy
 * environment it sets. Shared by the runner (which signs) and
 * apps/runner-egress-proxy (which verifies), so the two can't drift.
 *
 * How it fits together:
 *
 *   - Sandboxes of a project with egress join RUNNER_SANDBOX_NETWORK, a
 *     Docker network created with `internal: true`: no route off the
 *     host. The egress proxy is the only other container on it, and it
 *     also sits on a normal network with outbound access.
 *   - Each `docker exec` gets HTTP(S)_PROXY pointing at the proxy, with a
 *     credential in the URL's userinfo. Clients send it as
 *     `Proxy-Authorization: Basic ...`.
 *   - The credential lists the hosts the sandbox may reach, the run and
 *     step it belongs to and an expiry, HMAC-SHA256-signed with
 *     RUNNER_EGRESS_PROXY_SECRET. The proxy needs no database: it checks
 *     the signature and expiry, then the requested host against the list.
 *
 * Pure: node:crypto only, no third-party imports, so the proxy can load
 * it on its own (import as `@mergecrew/sandbox-driver/egress`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Shortest RUNNER_EGRESS_PROXY_SECRET accepted (`openssl rand -hex 32` gives 64). */
export const EGRESS_SECRET_MIN_LENGTH = 32;
/** Default proxy URL as sandboxes reach it on the sandbox network. */
export const DEFAULT_EGRESS_PROXY_URL = 'http://runner-egress-proxy:3128';
/** User name in the proxy URL. The credential is the password. */
export const EGRESS_PROXY_USER = 'mergecrew';
/** Most hosts one credential carries. */
export const MAX_EGRESS_HOSTS = 256;
/** Longest credential the proxy accepts. */
export const MAX_EGRESS_CREDENTIAL_LENGTH = 16 * 1024;

const PREFIX = 'v1';
/** Domain separation: this key signs nothing else. */
const MAC_CONTEXT = 'mergecrew-egress-credential';

export interface EgressCredentialClaims {
  /** Hostnames the holder may reach: exact names, `*.suffix` wildcards, or `*`. */
  hosts: string[];
  /** Expiry, unix seconds. */
  exp: number;
  /** For the audit log. */
  runId?: string;
  stepId?: string;
  projectId?: string;
  organizationId?: string;
}

export type EgressCredentialCheck =
  | { ok: true; claims: EgressCredentialClaims }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };

function mac(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${MAC_CONTEXT}.${PREFIX}.${payload}`).digest();
}

/**
 * `v1.<base64url JSON claims>.<base64url HMAC>`. Only URL-unreserved
 * characters, so it goes in a URL's userinfo without escaping.
 */
export function signEgressCredential(claims: EgressCredentialClaims, secret: string): string {
  if (!secret) throw new Error('egress credential: no secret');
  const body: Record<string, unknown> = { hosts: claims.hosts, exp: Math.floor(claims.exp) };
  if (claims.runId) body.runId = claims.runId;
  if (claims.stepId) body.stepId = claims.stepId;
  if (claims.projectId) body.projectId = claims.projectId;
  if (claims.organizationId) body.organizationId = claims.organizationId;
  const payload = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  return `${PREFIX}.${payload}.${mac(payload, secret).toString('base64url')}`;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const optionalId = (v: unknown): v is string | undefined =>
  v === undefined || (typeof v === 'string' && v.length <= 128);

/**
 * Check a credential's signature (constant time) and expiry. `nowMs`
 * is injectable for tests.
 */
export function verifyEgressCredential(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): EgressCredentialCheck {
  if (!secret || typeof token !== 'string' || token.length > MAX_EGRESS_CREDENTIAL_LENGTH) {
    return { ok: false, reason: 'malformed' };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'malformed' };
  const [, payload, sig] = parts as [string, string, string];
  if (!B64URL.test(payload) || !B64URL.test(sig)) return { ok: false, reason: 'malformed' };
  const expected = mac(payload, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'bad_signature' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'malformed' };
  }
  const c = raw as Record<string, unknown>;
  if (
    !Array.isArray(c.hosts) ||
    c.hosts.length > MAX_EGRESS_HOSTS ||
    !c.hosts.every((h) => typeof h === 'string' && h.length > 0 && h.length <= 253) ||
    typeof c.exp !== 'number' ||
    !Number.isFinite(c.exp) ||
    !optionalId(c.runId) ||
    !optionalId(c.stepId) ||
    !optionalId(c.projectId) ||
    !optionalId(c.organizationId)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (c.exp * 1000 <= nowMs) return { ok: false, reason: 'expired' };
  return {
    ok: true,
    claims: {
      hosts: c.hosts as string[],
      exp: c.exp,
      runId: c.runId as string | undefined,
      stepId: c.stepId as string | undefined,
      projectId: c.projectId as string | undefined,
      organizationId: c.organizationId as string | undefined,
    },
  };
}

/**
 * Hostname allowlist match: exact (case-insensitive), `*.suffix` for
 * strict subdomains, `*` for any host. The agents' HTTP tools
 * (packages/skills egress-policy.ts) use the same rules.
 */
export function hostMatchesAllowlist(host: string, allowlist: readonly string[]): boolean {
  const h = normalizeEgressHost(host);
  if (!h) return false;
  for (const raw of allowlist) {
    const pattern = normalizeEgressHost(raw);
    if (!pattern) continue;
    if (pattern === '*' || pattern === h) return true;
    if (pattern.startsWith('*.') && h.endsWith(pattern.slice(1)) && h.length > pattern.length - 1) {
      return true;
    }
  }
  return false;
}

/** Lower-case, trimmed, brackets and one trailing dot removed. */
export function normalizeEgressHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** Lower-cased, de-duplicated, blank entries dropped, order kept. */
export function normalizeEgressHosts(hosts: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of hosts) {
    const h = normalizeEgressHost(raw);
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

/**
 * Hosts that never go through the proxy: the sandbox itself. Tests that
 * start a local server keep working.
 */
export const EGRESS_NO_PROXY = 'localhost,127.0.0.1,::1';

/**
 * The environment that points a sandbox command's HTTP clients at the
 * proxy. npm, pnpm, yarn, pip, uv, poetry, git, go, cargo, bundler and
 * composer read HTTPS_PROXY / https_proxy; npm and yarn also get their
 * own config keys, and Node 24+ `fetch` honours the variables with
 * NODE_USE_ENV_PROXY.
 */
export function egressProxyEnv(proxyUrl: string, credential: string): Record<string, string> {
  const u = new URL(proxyUrl);
  u.username = EGRESS_PROXY_USER;
  u.password = credential;
  const url = u.toString().replace(/\/$/, '');
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: EGRESS_NO_PROXY,
    no_proxy: EGRESS_NO_PROXY,
    npm_config_proxy: url,
    npm_config_https_proxy: url,
    YARN_HTTP_PROXY: url,
    YARN_HTTPS_PROXY: url,
    NODE_USE_ENV_PROXY: '1',
  };
}

// --- Settings ------------------------------------------------------------

/**
 * How the docker driver gives sandboxes network access:
 *
 *   proxy    RUNNER_SANDBOX_NETWORK + RUNNER_EGRESS_PROXY_SECRET are set.
 *            Sandboxes with egress join the internal sandbox network and
 *            reach the outside only through the egress proxy.
 *   network  Deprecated: only RUNNER_EGRESS_NETWORK is set. Sandboxes with
 *            an allowlist join that network as they did before the proxy;
 *            whatever filtering it has is up to the host.
 *   off      Every sandbox runs with `--network none`.
 */
export type SandboxEgressSettings =
  | {
      mode: 'proxy';
      network: string;
      proxyUrl: string;
      secret: string;
      /** Messages for the runner's startup log (ignored settings). */
      notes: string[];
    }
  | { mode: 'network'; network: string; dnsResolver?: string; notes: string[] }
  | { mode: 'off'; notes: string[] };

/** Docker network names (`[a-zA-Z0-9][a-zA-Z0-9_.-]*`), never a built-in mode. */
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const RESERVED_NETWORKS = new Set(['none', 'host', 'bridge', 'default']);

function value(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v ? v : undefined;
}

function checkNetwork(key: string, name: string): string {
  if (!NETWORK_NAME.test(name) || RESERVED_NETWORKS.has(name) || name.includes(':')) {
    throw new Error(`${key} must be the name of a user-defined Docker network, got "${name}"`);
  }
  return name;
}

/** RUNNER_EGRESS_PROXY_URL: plain http, host and port only, no credentials. */
export function parseEgressProxyUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(
      `RUNNER_EGRESS_PROXY_URL must be a URL like ${DEFAULT_EGRESS_PROXY_URL}, got "${raw}"`,
    );
  }
  if (
    u.protocol !== 'http:' ||
    u.username ||
    u.password ||
    (u.pathname !== '/' && u.pathname !== '') ||
    u.search ||
    u.hash
  ) {
    throw new Error(
      `RUNNER_EGRESS_PROXY_URL must be http://host:port with no credentials or path, got "${raw}"`,
    );
  }
  return `http://${u.host}`;
}

/** RUNNER_EGRESS_PROXY_SECRET, checked for length. Undefined when unset. */
export function egressProxySecretFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const secret = value(env.RUNNER_EGRESS_PROXY_SECRET);
  if (secret !== undefined && secret.length < EGRESS_SECRET_MIN_LENGTH) {
    throw new Error(
      `RUNNER_EGRESS_PROXY_SECRET must be at least ${EGRESS_SECRET_MIN_LENGTH} characters (openssl rand -hex 32)`,
    );
  }
  return secret;
}

/**
 * Read the egress settings. Throws on an invalid value; a missing piece
 * only turns egress off (with a note saying why).
 *
 *   RUNNER_SANDBOX_NETWORK      internal network sandboxes join (compose: mergecrew-sandbox)
 *   RUNNER_EGRESS_PROXY_SECRET  shared with runner-egress-proxy
 *   RUNNER_EGRESS_PROXY_URL     default http://runner-egress-proxy:3128
 *   RUNNER_EGRESS_NETWORK       deprecated
 *   RUNNER_DNS_RESOLVER         deprecated, only with RUNNER_EGRESS_NETWORK
 */
export function sandboxEgressFromEnv(env: NodeJS.ProcessEnv): SandboxEgressSettings {
  const network = value(env.RUNNER_SANDBOX_NETWORK);
  const secret = egressProxySecretFromEnv(env);
  const proxyUrl = parseEgressProxyUrl(
    value(env.RUNNER_EGRESS_PROXY_URL) ?? DEFAULT_EGRESS_PROXY_URL,
  );
  const legacy = value(env.RUNNER_EGRESS_NETWORK);
  const dns = value(env.RUNNER_DNS_RESOLVER);
  if (network) checkNetwork('RUNNER_SANDBOX_NETWORK', network);
  if (legacy) checkNetwork('RUNNER_EGRESS_NETWORK', legacy);
  if (network && legacy && network === legacy) {
    throw new Error(
      'RUNNER_SANDBOX_NETWORK and RUNNER_EGRESS_NETWORK must not name the same network',
    );
  }

  if (network && secret) {
    const notes: string[] = [];
    if (legacy)
      notes.push('RUNNER_EGRESS_NETWORK is deprecated and ignored: sandboxes use the egress proxy');
    if (dns) notes.push('RUNNER_DNS_RESOLVER is ignored with the egress proxy');
    return { mode: 'proxy', network, proxyUrl, secret, notes };
  }
  if (legacy) {
    return {
      mode: 'network',
      network: legacy,
      ...(dns ? { dnsResolver: dns } : {}),
      notes: [
        'RUNNER_EGRESS_NETWORK is deprecated: set RUNNER_EGRESS_PROXY_SECRET and run runner-egress-proxy instead (docs/runners.md#network-egress)',
      ],
    };
  }
  const notes: string[] = [];
  if (secret && !network)
    notes.push('RUNNER_EGRESS_PROXY_SECRET is set but RUNNER_SANDBOX_NETWORK is not');
  if (dns) notes.push('RUNNER_DNS_RESOLVER is ignored without RUNNER_EGRESS_NETWORK');
  return { mode: 'off', notes };
}
