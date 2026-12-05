/**
 * The egress proxy: a forward HTTP proxy that is the only way out of the
 * internal sandbox network.
 *
 * Per connection:
 *
 *   1. Read the request head (CONNECT host:port for HTTPS, or an
 *      absolute-form `http://` request for plain HTTP).
 *   2. Verify the credential in Proxy-Authorization (HMAC signature and
 *      expiry, see @mergecrew/sandbox-driver/egress). Missing or bad: 407.
 *   3. Check the port (443 and 80 by default) and the host against the
 *      credential's host list. Not allowed: 403.
 *   4. Resolve the host and refuse it if any address is private,
 *      loopback, link-local, CGNAT, multicast, a metadata endpoint or
 *      otherwise not public (IPv4, IPv6, IPv4-mapped IPv6, NAT64): 403.
 *   5. Connect to an address that was checked (never resolving again,
 *      so DNS rebinding can't swap it), then tunnel bytes (CONNECT) or
 *      forward the one request with the credential stripped (HTTP).
 *
 * No TLS interception: for HTTPS the proxy sees the CONNECT host only,
 * never the traffic inside the tunnel. Every decision is logged as one
 * JSON line; that log is the egress audit trail.
 */
import net from 'node:net';
import {
  checkAddress,
  classifyIp,
  isLoopbackHostname,
  isMetadataHostname,
  systemResolver,
  type EgressOptions,
  type ResolvedAddress,
  type Resolver,
} from '@mergecrew/net';
import {
  verifyEgressCredential,
  type EgressCredentialClaims,
} from '@mergecrew/sandbox-driver/egress';
import {
  hostMatchesAllowlist,
  parseAbsoluteHttp,
  parseAuthority,
  type Target,
} from './allowlist.js';
import type { Logger } from './log.js';

export interface ProxyConfig {
  /** RUNNER_EGRESS_PROXY_SECRET. Undefined: every request gets 407. */
  secret: string | undefined;
  /** Destination ports allowed. */
  ports: number[];
  /**
   * Host names that may resolve to private addresses (an internal package
   * mirror). They must still be in the credential's list. Metadata and
   * link-local addresses stay blocked.
   */
  privateHosts: string[];
  headerTimeoutMs: number;
  connectTimeoutMs: number;
  /** Close a connection after this long without traffic either way. */
  idleTimeoutMs: number;
  maxConnections: number;
}

export const PROXY_DEFAULTS = {
  ports: [443, 80],
  headerTimeoutMs: 5_000,
  connectTimeoutMs: 10_000,
  idleTimeoutMs: 5 * 60_000,
  maxConnections: 1024,
} as const;

export interface ProxyDeps {
  logger: Logger;
  /** DNS lookup; injectable for tests. */
  resolver?: Resolver;
  /** Opens the upstream connection; injectable for tests. */
  connect?: (address: ResolvedAddress, port: number) => net.Socket;
  now?: () => number;
}

const HEAD_MAX_BYTES = 32 * 1024;
const REALM = 'mergecrew-egress';

type DenyReason =
  | 'bad_request'
  | 'not_configured'
  | 'auth_missing'
  | 'malformed'
  | 'bad_signature'
  | 'expired'
  | 'port'
  | 'host'
  | 'resolution'
  | 'upstream'
  | string;

interface Head {
  method: string;
  target: string;
  version: string;
  /** Raw header lines, in order. */
  lines: string[];
}

function parseHead(raw: string): Head | null {
  const lines = raw.split('\r\n');
  const m = /^([A-Z]{1,16}) (\S{1,8192}) (HTTP\/1\.[01])$/.exec(lines[0] ?? '');
  if (!m) return null;
  const headerLines = lines.slice(1);
  for (const l of headerLines) {
    // No obsolete line folding, no header without a name.
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+:/.test(l)) return null;
  }
  return { method: m[1]!, target: m[2]!, version: m[3]!, lines: headerLines };
}

function headerValues(head: Head, name: string): string[] {
  const lower = name.toLowerCase();
  const out: string[] = [];
  for (const l of head.lines) {
    const i = l.indexOf(':');
    if (l.slice(0, i).toLowerCase() === lower) out.push(l.slice(i + 1).trim());
  }
  return out;
}

/**
 * The credential from `Proxy-Authorization: Basic base64(user:password)`.
 * The runner puts it in the password; a bare user is accepted too.
 */
export function credentialFromProxyAuthorization(value: string | undefined): string | null {
  if (!value) return null;
  const m = /^Basic\s+([A-Za-z0-9+/=_-]+)$/i.exec(value.trim());
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  const user = colon < 0 ? decoded : decoded.slice(0, colon);
  const pass = colon < 0 ? '' : decoded.slice(colon + 1);
  const cred = decodeURIComponentSafe(pass || user);
  return cred || null;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const STATUS_TEXT: Record<number, string> = {
  200: 'Connection Established',
  400: 'Bad Request',
  403: 'Forbidden',
  407: 'Proxy Authentication Required',
  502: 'Bad Gateway',
};

function respond(socket: net.Socket, status: number, body: string): void {
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
  ];
  if (status === 407) lines.push(`Proxy-Authenticate: Basic realm="${REALM}"`);
  try {
    socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
  } catch {
    socket.destroy();
  }
}

/** Audit fields from the credential. */
function who(claims: EgressCredentialClaims | undefined) {
  if (!claims) return {};
  return {
    runId: claims.runId,
    stepId: claims.stepId,
    projectId: claims.projectId,
    organizationId: claims.organizationId,
  };
}

export type ResolveResult =
  | { ok: true; addresses: ResolvedAddress[] }
  | { ok: false; reason: string };

/**
 * Resolve `host` and check every address. Refused when any address is
 * not public (unless the host is an operator-listed private host, and
 * then never for metadata or link-local space). IPv4 addresses first:
 * containers often have no IPv6 route.
 */
export async function resolveVetted(
  host: string,
  privateHosts: readonly string[],
  resolver: Resolver = systemResolver,
): Promise<ResolveResult> {
  const opts: EgressOptions = { allowPrivate: false, allowPrivateHosts: privateHosts, resolver };
  const literal = classifyIp(host);
  if (literal.kind !== 'invalid') {
    const reason = checkAddress(host, host, opts);
    if (reason) return { ok: false, reason };
    return { ok: true, addresses: [{ address: literal.normalized!, family: literal.version! }] };
  }
  if (isMetadataHostname(host)) return { ok: false, reason: 'metadata' };
  if (isLoopbackHostname(host) && !privateHosts.includes(host)) {
    return { ok: false, reason: 'loopback' };
  }
  let addrs: ResolvedAddress[];
  try {
    addrs = await resolver(host);
  } catch {
    return { ok: false, reason: 'resolution' };
  }
  if (addrs.length === 0) return { ok: false, reason: 'resolution' };
  for (const a of addrs) {
    const reason = checkAddress(a.address, host, opts);
    if (reason) return { ok: false, reason };
  }
  // Connect to the normalised form of what was checked.
  const vetted = addrs.map((a) => {
    const c = classifyIp(a.address);
    return { address: c.normalized ?? a.address, family: (c.version ?? a.family) as 4 | 6 };
  });
  return {
    ok: true,
    addresses: [...vetted.filter((a) => a.family === 4), ...vetted.filter((a) => a.family === 6)],
  };
}

const defaultConnect = (a: ResolvedAddress, port: number): net.Socket =>
  net.connect({ host: a.address, port, family: a.family });

export function createEgressProxy(cfg: ProxyConfig, deps: ProxyDeps): net.Server {
  const log = deps.logger;
  const resolver = deps.resolver ?? systemResolver;
  const connect = deps.connect ?? defaultConnect;
  const now = deps.now ?? Date.now;

  const server = net.createServer((client) => {
    const src = client.remoteAddress;
    const chunks: Buffer[] = [];
    let size = 0;
    client.on('error', () => {
      /* handled by close */
    });
    client.setNoDelay(true);

    const timer = setTimeout(() => {
      log.warn(
        { event: 'egress.bad_request', src, reason: 'header_timeout' },
        'request head not received in time',
      );
      client.destroy();
    }, cfg.headerTimeoutMs);

    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      size += chunk.length;
      const buf = Buffer.concat(chunks, size);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (size > HEAD_MAX_BYTES) {
          clearTimeout(timer);
          client.removeListener('data', onData);
          log.warn(
            { event: 'egress.bad_request', src, reason: 'header_too_large' },
            'request head too large',
          );
          respond(client, 400, 'request head too large\n');
        }
        return;
      }
      clearTimeout(timer);
      client.removeListener('data', onData);
      // Hold anything after the head (early TLS bytes, a request body)
      // until the upstream is connected.
      client.pause();
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end + 4);
      void handle(client, head, rest, src).catch((err: unknown) => {
        log.error({ event: 'egress.error', src, err: (err as Error)?.message }, 'proxy error');
        client.destroy();
      });
    };
    client.on('data', onData);
    client.once('close', () => clearTimeout(timer));
  });
  server.maxConnections = cfg.maxConnections;

  const deny = (
    client: net.Socket,
    status: number,
    reason: DenyReason,
    fields: Record<string, unknown>,
    body: string,
  ): void => {
    log.info({ event: 'egress.denied', status, reason, ...fields }, 'denied');
    respond(client, status, body);
  };

  async function handle(
    client: net.Socket,
    rawHead: string,
    rest: Buffer,
    src: string | undefined,
  ) {
    const head = parseHead(rawHead);
    if (!head) {
      deny(client, 400, 'bad_request', { src }, 'malformed request\n');
      return;
    }
    const isConnect = head.method === 'CONNECT';
    const http = isConnect ? null : parseAbsoluteHttp(head.target);
    const target: Target | null = isConnect ? parseAuthority(head.target) : http;
    const method = head.method;
    if (!target) {
      deny(
        client,
        400,
        'bad_request',
        { src, method },
        'expected CONNECT host:port or an absolute http:// URL\n',
      );
      return;
    }
    const base = { src, method, host: target.host, port: target.port };

    // Credential.
    if (!cfg.secret) {
      deny(client, 407, 'not_configured', base, 'egress proxy has no secret configured\n');
      return;
    }
    const auth = headerValues(head, 'proxy-authorization');
    if (auth.length > 1) {
      deny(client, 400, 'bad_request', base, 'more than one Proxy-Authorization header\n');
      return;
    }
    const token = credentialFromProxyAuthorization(auth[0]);
    if (!token) {
      deny(client, 407, 'auth_missing', base, 'proxy credential required\n');
      return;
    }
    const check = verifyEgressCredential(token, cfg.secret, now());
    if (!check.ok) {
      deny(client, 407, check.reason, base, `proxy credential rejected (${check.reason})\n`);
      return;
    }
    const claims = check.claims;
    const fields = { ...base, ...who(claims) };

    // Port and host.
    if (!cfg.ports.includes(target.port)) {
      deny(client, 403, 'port', fields, `port ${target.port} is not allowed\n`);
      return;
    }
    if (!hostMatchesAllowlist(target.host, claims.hosts)) {
      deny(
        client,
        403,
        'host',
        fields,
        `${target.host} is not in this project's egress allowlist (runner.egress.allow in mergecrew.yaml)\n`,
      );
      return;
    }

    // Address checks: resolve once, refuse internal space, connect to
    // what was checked.
    const resolved = await resolveVetted(target.host, cfg.privateHosts, resolver);
    if (!resolved.ok) {
      const status = resolved.reason === 'resolution' ? 502 : 403;
      deny(
        client,
        status,
        resolved.reason,
        fields,
        status === 502
          ? `could not resolve ${target.host}\n`
          : `${target.host} resolves to a non-public address\n`,
      );
      return;
    }
    if (client.destroyed) return;

    const upstream = await openUpstream(resolved.addresses, target.port);
    if (!upstream) {
      deny(client, 502, 'upstream', fields, `could not connect to ${target.host}:${target.port}\n`);
      return;
    }
    if (client.destroyed) {
      upstream.socket.destroy();
      return;
    }
    const { socket, address } = upstream;
    const startedAt = now();
    log.info({ event: 'egress.allowed', ...fields, ip: address }, 'allowed');

    let bytesUp = 0;
    let bytesDown = 0;
    client.on('data', (b: Buffer) => {
      bytesUp += b.length;
    });
    socket.on('data', (b: Buffer) => {
      bytesDown += b.length;
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      client.destroy();
      socket.destroy();
      log.info(
        {
          event: 'egress.closed',
          ...fields,
          ip: address,
          bytesUp,
          bytesDown,
          durationMs: now() - startedAt,
        },
        'closed',
      );
    };
    client.once('close', close);
    socket.once('close', close);
    client.setTimeout(cfg.idleTimeoutMs, close);
    socket.setTimeout(cfg.idleTimeoutMs, close);

    if (isConnect) {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    } else {
      socket.write(Buffer.from(upstreamHead(head, http!), 'latin1'));
    }
    if (rest.length > 0) {
      bytesUp += rest.length;
      socket.write(rest);
    }
    client.pipe(socket);
    socket.pipe(client);
    client.resume();
  }

  /** Try each checked address in turn. */
  async function openUpstream(
    addresses: ResolvedAddress[],
    port: number,
  ): Promise<{ socket: net.Socket; address: string } | null> {
    for (const a of addresses) {
      const socket = await new Promise<net.Socket | null>((resolve) => {
        const s = connect(a, port);
        const fail = () => {
          s.destroy();
          resolve(null);
        };
        s.setTimeout(cfg.connectTimeoutMs, fail);
        s.once('error', fail);
        s.once('connect', () => {
          s.setTimeout(0);
          s.removeListener('error', fail);
          s.on('error', () => {
            /* the tunnel's close handler cleans up */
          });
          resolve(s);
        });
      });
      if (socket) return { socket, address: a.address };
    }
    return null;
  }

  return server;
}

/** Hop-by-hop and proxy headers that never go upstream. */
const DROP_UPSTREAM = new Set([
  'proxy-authorization',
  'proxy-connection',
  'connection',
  'keep-alive',
  'host',
  'te',
  'upgrade',
]);

/**
 * The plain-HTTP request as the origin sees it: origin-form target, the
 * Host from the URL that was checked, no proxy credential, and
 * `Connection: close` so the connection serves this one request.
 */
function upstreamHead(head: Head, target: Target & { path: string }): string {
  const lines = head.lines.filter(
    (l) => !DROP_UPSTREAM.has(l.slice(0, l.indexOf(':')).toLowerCase()),
  );
  const h = target.host.includes(':') ? `[${target.host}]` : target.host;
  const hostValue = target.port === 80 ? h : `${h}:${target.port}`;
  return [
    `${head.method} ${target.path} ${head.version}`,
    `Host: ${hostValue}`,
    ...lines,
    'Connection: close',
    '',
    '',
  ].join('\r\n');
}
