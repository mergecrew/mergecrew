/**
 * The Docker API policy proxy's HTTP side.
 *
 *   POST /containers/create   body parsed and checked (policy.ts); the
 *                             validated JSON is forwarded, never the raw bytes
 *   POST /images/create       query checked; a canonical query is forwarded
 *   GET  /info                answered here with the default registry only
 *                             (the docker CLI asks for it before a pull)
 *   anything else             forwarded unchanged, streaming both ways;
 *                             the upstream proxy's path rules decide
 *
 * Connection upgrades (`docker exec`, `docker attach`) are forwarded as a
 * raw tunnel once the upstream answers `101 Switching Protocols`. Until
 * then nothing the client sends after the request reaches the upstream,
 * so a refused upgrade can't carry a second, unchecked request on the
 * same connection. Requests this proxy inspects are never upgraded.
 *
 * Fail closed: a path that isn't in canonical form, a body that is too
 * large, not JSON or fails the policy, and any internal error are
 * refused.
 */
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ProxyConfig, Upstream } from './config.js';
import { PolicyError, checkContainerCreate, checkImagePull } from './policy.js';

/** Largest container-create body accepted. */
export const MAX_CREATE_BODY_BYTES = 256 * 1024;
/** Largest body on an upgrade request (`docker exec` start sends ~60 bytes). */
export const MAX_UPGRADE_BODY_BYTES = 64 * 1024;
/** Answer to `GET /info`: the default registry, nothing about the host. */
export const INFO_RESPONSE = { IndexServerAddress: 'https://index.docker.io/v1/' };

export interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export const jsonLogger: Logger = {
  info: (obj, msg) => console.log(JSON.stringify({ level: 'info', time: Date.now(), ...obj, msg })),
  warn: (obj, msg) => console.log(JSON.stringify({ level: 'warn', time: Date.now(), ...obj, msg })),
};

export type Route =
  | { kind: 'create' | 'pull' | 'info' | 'health' | 'forward'; path: string; query: string }
  | { kind: 'reject'; status: number; reason: string; path: string; query: string };

const VERSION = '(?:/v[0-9.]+)?';
const CREATE = new RegExp(`^${VERSION}/containers/create$`);
const PULL = new RegExp(`^${VERSION}/images/create$`);
const INFO = new RegExp(`^${VERSION}/info$`);
const HEALTH = /^\/_policy\/healthz$/;
/** Paths the Docker CLI sends: no percent-encoding, no empty or dot segments. */
const CANONICAL_PATH = /^\/[A-Za-z0-9._\-/]*$/;

/**
 * Decide what to do with a request from its method and raw URL. The path
 * must already be canonical, so the path this proxy matches is the path
 * the upstream proxy and the daemon will see.
 */
export function classify(method: string, url: string): Route {
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q + 1);
  const reject = (status: number, reason: string): Route => ({
    kind: 'reject',
    status,
    reason,
    path,
    query,
  });
  if (
    !CANONICAL_PATH.test(path) ||
    path.includes('//') ||
    /(^|\/)\.{1,2}(\/|$)/.test(path) ||
    query.includes('#')
  ) {
    return reject(400, 'request path is not in canonical form');
  }
  if (HEALTH.test(path)) return { kind: 'health', path, query };
  if (method === 'POST' && CREATE.test(path)) return { kind: 'create', path, query };
  if (method === 'POST' && PULL.test(path)) return { kind: 'pull', path, query };
  if (method === 'GET' && INFO.test(path)) return { kind: 'info', path, query };
  return { kind: 'forward', path, query };
}

/** Hop-by-hop headers, never forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/** Headers to forward, from raw [name, value, ...] pairs. */
function forwardHeaders(raw: string[], drop: string[] = []): [string, string][] {
  const listed = new Set<string>(drop.map((d) => d.toLowerCase()));
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() === 'connection') {
      for (const t of raw[i + 1]!.split(',')) listed.add(t.trim().toLowerCase());
    }
  }
  const out: [string, string][] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || listed.has(lower)) continue;
    out.push([name, raw[i + 1]!]);
  }
  return out;
}

function hostHeader(up: Upstream): string {
  return 'socketPath' in up ? 'docker' : `${up.host}:${up.port}`;
}

function target(up: Upstream): http.RequestOptions {
  return 'socketPath' in up ? { socketPath: up.socketPath } : { host: up.host, port: up.port };
}

function errorBody(reason: string): string {
  return JSON.stringify({ message: `sandbox policy: ${reason}` });
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Read a request body, refusing more than `limit` bytes. */
function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > limit) {
      reject(new HttpError(413, `request body larger than ${limit} bytes`));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        // Stop reading; the refusal closes the connection.
        req.removeAllListeners('data');
        req.pause();
        reject(new HttpError(413, `request body larger than ${limit} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Client addresses allowed by DOCKER_POLICY_ALLOW_FROM, re-resolved as containers come and go. */
export class ClientAllowList {
  private addrs = new Set<string>();
  private resolvedAt = Number.NEGATIVE_INFINITY;
  private pending: Promise<void> | undefined;

  constructor(
    private readonly names: string[],
    private readonly resolve: (name: string) => Promise<string[]> = async (name) =>
      (await lookup(name, { all: true })).map((a) => a.address),
    private readonly now: () => number = Date.now,
  ) {}

  private refresh(): Promise<void> {
    this.pending ??= (async () => {
      const next = new Set<string>();
      for (const n of this.names) {
        const found = await this.resolve(n).catch(() => [] as string[]);
        for (const a of found) next.add(normaliseAddr(a));
      }
      this.addrs = next;
      this.resolvedAt = this.now();
    })().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  async allows(addr: string | undefined): Promise<boolean> {
    if (this.names.length === 0) return true;
    if (!addr) return false;
    const a = normaliseAddr(addr);
    const age = this.now() - this.resolvedAt;
    if (age > 30_000 || (!this.addrs.has(a) && age > 2_000)) await this.refresh();
    return this.addrs.has(a);
  }
}

function normaliseAddr(a: string): string {
  return a.startsWith('::ffff:') && isIP(a.slice(7)) === 4 ? a.slice(7) : a;
}

function isLoopback(addr: string | undefined): boolean {
  const a = normaliseAddr(addr ?? '');
  return a === '::1' || a.startsWith('127.');
}

export function createProxyServer(cfg: ProxyConfig, log: Logger = jsonLogger): http.Server {
  const allowList = new ClientAllowList(cfg.allowFrom);
  const host = hostHeader(cfg.upstream);

  const refuse = (
    res: http.ServerResponse,
    req: http.IncomingMessage,
    status: number,
    reason: string,
    path: string,
  ) => {
    log.warn(
      { event: 'docker_policy.refused', method: req.method, path, status, reason },
      'request refused',
    );
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const body = errorBody(reason);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Connection: 'close',
    });
    // `Connection: close` makes the server close the connection after
    // this answer, so nothing else the client sent on it is read.
    res.end(body);
  };

  /** Forward a request upstream and stream the answer back. */
  const forward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: string,
    body?: Buffer,
  ) => {
    const headers = forwardHeaders(
      req.rawHeaders,
      body ? ['content-length', 'content-type', 'content-encoding'] : [],
    );
    headers.push(['Host', host]);
    if (body) {
      headers.push(['Content-Type', 'application/json']);
      headers.push(['Content-Length', String(body.length)]);
    }
    const up = http.request({
      ...target(cfg.upstream),
      method: req.method,
      path: url,
      headers: headers.flat() as unknown as http.OutgoingHttpHeaders,
      agent: false,
    });
    up.on('response', (ures) => {
      const out = forwardHeaders(ures.rawHeaders);
      res.writeHead(ures.statusCode ?? 502, ures.statusMessage, out.flat());
      res.flushHeaders();
      ures.pipe(res);
      ures.on('error', () => res.destroy());
    });
    up.on('error', (err) => {
      if (!res.headersSent) {
        refuse(res, req, 502, 'Docker API upstream unavailable', url.split('?')[0]!);
      } else {
        res.destroy();
      }
      log.warn({ event: 'docker_policy.upstream_error', err: err.message }, 'upstream error');
    });
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    if (body) up.end(body);
    else req.pipe(up);
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const route = classify(req.method ?? '', req.url ?? '');
    if (route.kind === 'reject') {
      refuse(res, req, route.status, route.reason, route.path);
      return;
    }
    if (route.kind === 'health') {
      if (!isLoopback(req.socket.remoteAddress)) {
        refuse(res, req, 403, 'health endpoint is local only', route.path);
        return;
      }
      const ok = await pingUpstream(cfg.upstream, host);
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'text/plain' });
      res.end(ok ? 'OK' : 'upstream unavailable');
      return;
    }
    if (!(await allowList.allows(req.socket.remoteAddress))) {
      refuse(res, req, 403, 'client not allowed', route.path);
      return;
    }
    const te = req.headers['transfer-encoding'];
    if (te !== undefined && !(req.method === 'POST' || req.method === 'PUT')) {
      refuse(res, req, 400, 'unexpected request body', route.path);
      return;
    }
    try {
      switch (route.kind) {
        case 'info': {
          const body = JSON.stringify(INFO_RESPONSE);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
          return;
        }
        case 'pull': {
          const body = await readBody(req, 0);
          if (body.length > 0) throw new HttpError(400, 'image pulls take no request body');
          const query = checkImagePull(new URLSearchParams(route.query), cfg.policy);
          log.info(
            { event: 'docker_policy.pull', image: query.get('fromImage'), tag: query.get('tag') },
            'image pull allowed',
          );
          forward(req, res, `${route.path}?${query}`, Buffer.alloc(0));
          return;
        }
        case 'create': {
          const enc = req.headers['content-encoding'];
          if (enc !== undefined && enc !== 'identity') {
            throw new HttpError(415, 'compressed request bodies are not accepted');
          }
          const raw = await readBody(req, MAX_CREATE_BODY_BYTES);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString('utf8'));
          } catch {
            throw new HttpError(400, 'container create body is not valid JSON');
          }
          const { body, query } = checkContainerCreate(
            parsed,
            new URLSearchParams(route.query),
            cfg.policy,
          );
          log.info(
            { event: 'docker_policy.create', name: query.get('name'), image: body.Image },
            'container create allowed',
          );
          forward(req, res, `${route.path}?${query}`, Buffer.from(JSON.stringify(body), 'utf8'));
          return;
        }
        case 'forward':
          forward(req, res, req.url ?? '/');
          return;
      }
    } catch (err) {
      if (err instanceof PolicyError) refuse(res, req, 403, err.message, route.path);
      else if (err instanceof HttpError) refuse(res, req, err.status, err.message, route.path);
      else {
        log.warn(
          { event: 'docker_policy.error', err: (err as Error)?.message ?? String(err) },
          'internal error',
        );
        refuse(res, req, 500, 'internal policy error', route.path);
      }
    }
  };

  const handleUpgrade = async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const deny = (status: number, reason: string, path: string) => {
      log.warn(
        { event: 'docker_policy.refused', method: req.method, path, status, reason, upgrade: true },
        'request refused',
      );
      const body = errorBody(reason);
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
          `Connection: close\r\n\r\n${body}`,
      );
    };
    const route = classify(req.method ?? '', req.url ?? '');
    if (route.kind === 'reject') return deny(route.status, route.reason, route.path);
    if (route.kind !== 'forward') {
      return deny(403, 'this endpoint does not take a connection upgrade', route.path);
    }
    if (!(await allowList.allows(req.socket.remoteAddress))) {
      return deny(403, 'client not allowed', route.path);
    }
    if (req.headers['transfer-encoding'] !== undefined) {
      return deny(400, 'chunked upgrade requests are not accepted', route.path);
    }
    const cl = Number(req.headers['content-length'] ?? '0');
    if (!Number.isSafeInteger(cl) || cl < 0 || cl > MAX_UPGRADE_BODY_BYTES) {
      return deny(413, 'upgrade request body too large', route.path);
    }

    // Node reads the request body (Content-Length) into `req`; `head` is
    // whatever the client sent after it. Nothing of that reaches the
    // upstream until it has confirmed the upgrade.
    let body: Buffer;
    try {
      body = await readBody(req, MAX_UPGRADE_BODY_BYTES);
    } catch {
      return deny(413, 'upgrade request body too large', route.path);
    }
    const rest = head;
    socket.pause();

    const headers = forwardHeaders(req.rawHeaders, ['content-length']);
    headers.push(['Host', host]);
    headers.push(['Connection', 'Upgrade']);
    headers.push(['Upgrade', String(req.headers.upgrade ?? 'tcp')]);
    headers.push(['Content-Length', String(cl)]);
    const up = http.request({
      ...target(cfg.upstream),
      method: req.method,
      path: req.url,
      headers: headers.flat() as unknown as http.OutgoingHttpHeaders,
      agent: false,
    });
    up.on('upgrade', (ures, upSocket, upHead) => {
      let head = `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage ?? ''}\r\n`;
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        head += `${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(`${head}\r\n`);
      if (upHead.length > 0) socket.write(upHead);
      if (rest.length > 0) upSocket.write(rest);
      upSocket.on('error', () => {
        upSocket.destroy();
        socket.destroy();
      });
      socket.on('error', () => upSocket.destroy());
      socket.on('close', () => upSocket.destroy());
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      socket.resume();
    });
    up.on('response', (ures) => {
      // Not upgraded: relay the answer, then close the client connection.
      const chunks: Buffer[] = [];
      let size = 0;
      ures.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= 64 * 1024) chunks.push(c);
      });
      ures.on('end', () => {
        const payload = Buffer.concat(chunks);
        let headText = `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage ?? ''}\r\n`;
        for (const [name, value] of forwardHeaders(ures.rawHeaders, ['content-length'])) {
          headText += `${name}: ${value}\r\n`;
        }
        headText += `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
        socket.end(Buffer.concat([Buffer.from(headText), payload]));
        up.destroy();
      });
    });
    up.on('error', (err) => {
      log.warn({ event: 'docker_policy.upstream_error', err: err.message }, 'upstream error');
      deny(502, 'Docker API upstream unavailable', route.path);
    });
    up.end(body);
  };

  const server = http.createServer(
    { requestTimeout: 120_000, headersTimeout: 60_000, keepAliveTimeout: 5_000 },
    (req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
    },
  );
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  return server;
}

/** True when the upstream answers `GET /_ping` with 200. */
export function pingUpstream(up: Upstream, host = hostHeader(up)): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        ...target(up),
        method: 'GET',
        path: '/_ping',
        headers: { Host: host },
        agent: false,
        timeout: 3_000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}
