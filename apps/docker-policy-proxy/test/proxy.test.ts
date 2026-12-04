import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { policyFromEnv, type ProxyConfig } from '../src/config.js';
import {
  ClientAllowList,
  classify,
  createProxyServer,
  MAX_CREATE_BODY_BYTES,
} from '../src/proxy.js';

const NAME = 'mergecrew-11111111-2222-3333-4444-555555555555-abcdef01';
const EXEC = 'e'.repeat(64);
const quiet = { info: () => undefined, warn: () => undefined };

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  upgrade?: boolean;
}

/** A stand-in for the upstream proxy / daemon that records what reaches it. */
let seen: Seen[] = [];
let upstream: http.Server;
let proxy: http.Server;
let port = 0;

function body(): Record<string, any> {
  return JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'create-cli-29.json'), 'utf8'));
}

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: b });
      if (req.url === '/_ping') return res.end('OK');
      if (req.url!.includes('/logs')) {
        // A streamed answer, in pieces.
        res.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' });
        res.write('line 1\n');
        setTimeout(() => res.end('line 2\n'), 20);
        return;
      }
      res.writeHead(req.url!.includes('/containers/create') ? 201 : 200, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  upstream.on('upgrade', async (req, socket) => {
    let b = '';
    for await (const c of req) b += c;
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: b, upgrade: true });
    if (req.url!.includes('/refuse/')) {
      // Like the upstream proxy refusing a path: a plain answer, connection kept open.
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 9\r\n\r\nforbidden',
      );
      socket.on('data', (d) =>
        seen.push({ method: 'RAW', url: '', headers: {}, body: d.toString() }),
      );
      return;
    }
    socket.write(
      'HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    );
    socket.write('hello from exec\n');
    socket.on('data', (d) => socket.write(`echo:${d}`));
    socket.on('end', () => socket.end('bye\n'));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as AddressInfo).port;
  const cfg: ProxyConfig = {
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: upPort },
    allowFrom: [],
    policy: policyFromEnv({
      DOCKER_POLICY_SANDBOX_USER: '10003:10003',
      RUNNER_OCI_RUNTIME: 'runc',
    }),
  };
  proxy = createProxyServer(cfg, quiet);
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  port = (proxy.address() as AddressInfo).port;
});

afterAll(() => {
  proxy?.close();
  upstream?.close();
});

beforeEach(() => {
  seen = [];
});

function request(
  method: string,
  url: string,
  opts: { body?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, headers: opts.headers, agent: false },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: b, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Send raw bytes and collect everything until the server closes (or `ms`). */
function raw(bytes: string, ms = 300): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('close', () => resolve(out));
    s.on('error', () => resolve(out));
    s.write(bytes);
    setTimeout(() => s.destroy(), ms);
  });
}

describe('classify', () => {
  it.each([
    ['POST', '/v1.41/containers/create?name=x', 'create'],
    ['POST', '/containers/create', 'create'],
    ['POST', '/v1.47/images/create?fromImage=node', 'pull'],
    ['GET', '/v1.41/info', 'info'],
    ['GET', '/info', 'info'],
    ['GET', '/_policy/healthz', 'health'],
    ['POST', `/v1.41/containers/${NAME}/start`, 'forward'],
    ['GET', '/v1.41/containers/create', 'forward'],
    ['POST', '/v1.41/containers/create2', 'forward'],
    ['POST', '/v1.41//containers/create', 'reject'],
    ['POST', '/v1.41/containers/%63reate', 'reject'],
    ['POST', '/v1.41/containers/x/../create', 'reject'],
    ['POST', '/v1.41/containers/./create', 'reject'],
    ['POST', '/v1.41/containers/create/', 'forward'],
    ['POST', 'http://docker/containers/create', 'reject'],
    ['POST', '*', 'reject'],
  ])('%s %s -> %s', (method, url, kind) => {
    expect(classify(method, url).kind).toBe(kind);
  });
});

describe('policy proxy over HTTP', () => {
  it('forwards other calls unchanged, query included', async () => {
    const r = await request('DELETE', `/v1.41/containers/${NAME}?force=1`);
    expect(r.status).toBe(200);
    expect(seen).toEqual([
      expect.objectContaining({ method: 'DELETE', url: `/v1.41/containers/${NAME}?force=1` }),
    ]);
  });

  it('streams responses', async () => {
    const r = await request('GET', `/v1.41/containers/${NAME}/logs?follow=1&stdout=1`);
    expect(r.body).toBe('line 1\nline 2\n');
  });

  it('forwards an allowed create as the validated JSON with a canonical query', async () => {
    const b = body();
    const r = await request('POST', `/v1.47/containers/create?name=${NAME}`, {
      body: JSON.stringify(b),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(r.status).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`/v1.47/containers/create?name=${NAME}`);
    expect(JSON.parse(seen[0]!.body)).toEqual(b);
    expect(seen[0]!.headers['content-type']).toBe('application/json');
  });

  it('forwards the parsed object, so duplicate keys reach the daemon once', async () => {
    const text = JSON.stringify(body()).replace(
      '"Privileged":false',
      '"Privileged":true,"Privileged":false',
    );
    const r = await request('POST', `/v1.47/containers/create?name=${NAME}`, { body: text });
    expect(r.status).toBe(201);
    expect(seen[0]!.body).not.toContain('"Privileged":true');
  });

  it('refuses a privileged create with a Docker-style error and never contacts the daemon', async () => {
    const b = body();
    b.HostConfig.Privileged = true;
    const r = await request('POST', `/v1.47/containers/create?name=${NAME}`, {
      body: JSON.stringify(b),
    });
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body).message).toMatch(/sandbox policy: HostConfig.Privileged/);
    expect(seen).toHaveLength(0);
  });

  it('refuses bodies that are not JSON, too large, or compressed', async () => {
    const url = `/v1.47/containers/create?name=${NAME}`;
    expect((await request('POST', url, { body: '{"Image":' })).status).toBe(400);
    expect(
      (await request('POST', url, { body: 'x'.repeat(MAX_CREATE_BODY_BYTES + 1) })).status,
    ).toBe(413);
    expect(
      (await request('POST', url, { body: '{}', headers: { 'Content-Encoding': 'gzip' } })).status,
    ).toBe(415);
    expect(seen).toHaveLength(0);
  });

  it('refuses a chunked body that grows past the limit', async () => {
    const out = await raw(
      `POST /v1.47/containers/create?name=${NAME} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n` +
        `40000\r\n${'x'.repeat(0x40000)}\r\n10\r\n${'x'.repeat(16)}\r\n0\r\n\r\n`,
    );
    expect(out).toMatch(/^HTTP\/1.1 413/);
    expect(seen).toHaveLength(0);
  });

  it('checks image pulls and forwards a canonical query', async () => {
    const ok = await request('POST', '/v1.41/images/create?fromImage=node&tag=22');
    expect(ok.status).toBe(200);
    expect(seen[0]!.url).toBe('/v1.41/images/create?fromImage=node&tag=22');
    const bad = await request('POST', '/v1.41/images/create?fromImage=evil.example.com%2Fx&tag=1');
    expect(bad.status).toBe(403);
    expect(JSON.parse(bad.body).message).toMatch(/allowed registry/);
    const withBody = await request('POST', '/v1.41/images/create?fromImage=node&tag=22', {
      body: 'tar',
    });
    expect(withBody.status).toBe(413);
    expect(seen).toHaveLength(1);
  });

  it('answers GET /info itself with the default registry only', async () => {
    const r = await request('GET', '/v1.41/info');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ IndexServerAddress: 'https://index.docker.io/v1/' });
    expect(seen).toHaveLength(0);
  });

  it('refuses paths that are not in canonical form', async () => {
    for (const url of [
      '/v1.41//containers/create',
      '/v1.41/containers/%63reate',
      '/v1.41/x/../containers/create',
    ]) {
      expect((await request('POST', url, { body: '{}' })).status).toBe(400);
    }
    expect(seen).toHaveLength(0);
  });

  it('checks every request on a keep-alive connection', async () => {
    const bad = JSON.stringify({
      ...body(),
      HostConfig: { ...body().HostConfig, Privileged: true },
    });
    const out = await raw(
      `GET /_ping HTTP/1.1\r\nHost: x\r\n\r\n` +
        `POST /v1.47/containers/create?name=${NAME} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${bad.length}\r\n\r\n${bad}`,
    );
    expect(out).toMatch(/HTTP\/1.1 200[\s\S]*HTTP\/1.1 403/);
    expect(seen.map((s) => s.url)).toEqual(['/_ping']);
  });

  it('answers the local health check from the upstream ping', async () => {
    const r = await request('GET', '/_policy/healthz');
    expect(r.status).toBe(200);
  });
});

describe('connection upgrades (docker exec / attach)', () => {
  it('tunnels an upgraded exec stream both ways, request body included', async () => {
    const execBody = '{"Detach":false,"Tty":false}';
    const out = await new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      let got = '';
      s.on('data', (d) => {
        got += d;
        if (got.includes('hello from exec') && !got.includes('echo:')) s.write('ping');
        if (got.includes('echo:ping')) s.end();
      });
      s.on('close', () => resolve(got));
      s.write(
        `POST /v1.41/exec/${EXEC}/start HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${execBody.length}\r\n\r\n${execBody}`,
      );
    });
    expect(out).toMatch(/^HTTP\/1.1 101 UPGRADED\r\n/);
    expect(out).toContain('hello from exec');
    expect(out).toContain('echo:ping');
    expect(out).toContain('bye');
    expect(seen[0]).toMatchObject({ url: `/v1.41/exec/${EXEC}/start`, upgrade: true });
    expect(seen[0]!.body).toBe(execBody);
  });

  it('when the upstream refuses the upgrade, relays the answer and sends nothing else upstream', async () => {
    const bad = JSON.stringify({
      ...body(),
      HostConfig: { ...body().HostConfig, Privileged: true },
    });
    const smuggled = `POST /v1.47/containers/create?name=${NAME} HTTP/1.1\r\nHost: x\r\nContent-Length: ${bad.length}\r\n\r\n${bad}`;
    const out = await raw(
      `POST /v1.41/refuse/${EXEC}/start HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 2\r\n\r\n{}` +
        smuggled,
      500,
    );
    expect(out).toMatch(/^HTTP\/1.1 403 Forbidden[\s\S]*forbidden$/);
    expect(seen.filter((s) => s.method === 'RAW')).toEqual([]);
    expect(seen.some((s) => s.url.includes('/containers/create'))).toBe(false);
  });

  it('never upgrades a request it inspects', async () => {
    const out = await raw(
      `POST /v1.47/containers/create?name=${NAME} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 2\r\n\r\n{}`,
    );
    expect(out).toMatch(/^HTTP\/1.1 403/);
    expect(seen).toHaveLength(0);
  });
});

describe('ClientAllowList', () => {
  it('allows only the addresses the names resolve to, and re-resolves on a miss', async () => {
    let now = 0;
    let addrs = ['10.0.0.5'];
    const list = new ClientAllowList(
      ['runner'],
      async () => addrs,
      () => now,
    );
    expect(await list.allows('10.0.0.5')).toBe(true);
    expect(await list.allows('::ffff:10.0.0.5')).toBe(true);
    expect(await list.allows('10.0.0.6')).toBe(false);
    addrs = ['10.0.0.6'];
    now += 5_000;
    expect(await list.allows('10.0.0.6')).toBe(true);
    expect(await list.allows('10.0.0.5')).toBe(false);
    expect(await list.allows(undefined)).toBe(false);
  });

  it('allows anyone when no names are configured', async () => {
    expect(await new ClientAllowList([]).allows('192.0.2.1')).toBe(true);
  });
});
