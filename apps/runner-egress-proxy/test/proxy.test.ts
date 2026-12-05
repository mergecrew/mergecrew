import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { signEgressCredential } from '@mergecrew/sandbox-driver/egress';
import type { ResolvedAddress } from '@mergecrew/net';
import {
  createEgressProxy,
  credentialFromProxyAuthorization,
  PROXY_DEFAULTS,
  resolveVetted,
  type ProxyConfig,
} from '../src/proxy.js';
import type { Logger } from '../src/log.js';

const SECRET = 'a'.repeat(64);
const NOW = Date.UTC(2026, 0, 1);

const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V6 = '2606:2800:220:1:248:1893:25c8:1946';

// Fake DNS: name -> addresses. Unknown names fail to resolve.
const DNS: Record<string, ResolvedAddress[]> = {
  'registry.npmjs.org': [
    { address: PUBLIC_V6, family: 6 },
    { address: PUBLIC_V4, family: 4 },
  ],
  'files.pythonhosted.org': [{ address: PUBLIC_V4, family: 4 }],
  'not-allowed.example': [{ address: PUBLIC_V4, family: 4 }],
  'internal.example': [{ address: '10.1.2.3', family: 4 }],
  'mixed.example': [
    { address: PUBLIC_V4, family: 4 },
    { address: '192.168.1.10', family: 4 },
  ],
  'mapped.example': [{ address: '::ffff:127.0.0.1', family: 6 }],
  'meta.example': [{ address: '169.254.169.254', family: 4 }],
  'cgnat.example': [{ address: '100.64.0.1', family: 4 }],
  'ula.example': [{ address: 'fd00::1', family: 6 }],
  'mirror.internal': [{ address: '10.9.9.9', family: 4 }],
};

interface Captured {
  logs: Array<Record<string, unknown>>;
  connects: Array<{ address: string; port: number }>;
  lookups: string[];
}

let upstream: net.Server;
let upstreamPort: number;
let upstreamReceived: Buffer[] = [];

beforeAll(async () => {
  // Echo server standing in for every destination: answers a plain HTTP
  // request with 200 and echoes anything else back, prefixed.
  upstream = net.createServer((s) => {
    s.on('data', (b: Buffer) => {
      upstreamReceived.push(b);
      const text = b.toString('latin1');
      if (/^[A-Z]+ \/\S* HTTP\/1\.1\r\n/.test(text)) {
        s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      } else {
        s.write(Buffer.concat([Buffer.from('echo:'), b]));
      }
    });
    s.on('error', () => {});
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = (upstream.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => upstream.close(() => r()));
});

let proxy: net.Server;
let proxyPort: number;
let cap: Captured;

async function startProxy(overrides: Partial<ProxyConfig> = {}): Promise<void> {
  cap = { logs: [], connects: [], lookups: [] };
  const logger: Logger = {
    info: (f) => cap.logs.push(f),
    warn: (f) => cap.logs.push(f),
    error: (f) => cap.logs.push(f),
  };
  proxy = createEgressProxy(
    {
      secret: SECRET,
      ports: [...PROXY_DEFAULTS.ports],
      privateHosts: [],
      headerTimeoutMs: 2000,
      connectTimeoutMs: 2000,
      idleTimeoutMs: 10_000,
      maxConnections: 100,
      ...overrides,
    },
    {
      logger,
      now: () => NOW,
      resolver: async (host) => {
        cap.lookups.push(host);
        const r = DNS[host];
        if (!r) throw new Error('ENOTFOUND');
        return r;
      },
      connect: (a, port) => {
        cap.connects.push({ address: a.address, port });
        // Pretend IPv6 is unreachable, like in most containers.
        if (a.family === 6) {
          const s = new net.Socket();
          setImmediate(() => s.destroy(new Error('ENETUNREACH')));
          return s;
        }
        return net.connect(upstreamPort, '127.0.0.1');
      },
    },
  );
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  proxyPort = (proxy.address() as AddressInfo).port;
}

beforeEach(async () => {
  upstreamReceived = [];
  await startProxy();
});

afterEach(async () => {
  await new Promise<void>((r) => proxy.close(() => r()));
});

function credential(hosts: string[], over: Partial<{ exp: number; secret: string }> = {}): string {
  return signEgressCredential(
    {
      hosts,
      exp: over.exp ?? NOW / 1000 + 600,
      runId: 'run-1',
      stepId: 'step-1',
      projectId: 'proj-1',
    },
    over.secret ?? SECRET,
  );
}

function basic(token: string): string {
  return `Proxy-Authorization: Basic ${Buffer.from(`mergecrew:${token}`).toString('base64')}\r\n`;
}

/** Send `raw`, collect everything until the proxy closes the connection. */
function exchange(raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1', () => s.write(raw));
    const out: Buffer[] = [];
    s.on('data', (b: Buffer) => out.push(b));
    s.on('close', () => resolve(Buffer.concat(out).toString('latin1')));
    s.on('error', reject);
    s.setTimeout(5000, () => {
      s.destroy();
      reject(new Error('timeout'));
    });
  });
}

const connectReq = (authority: string, auth = '') =>
  `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`;

const denied = () => cap.logs.filter((l) => l.event === 'egress.denied');

describe('credential', () => {
  it('407 without Proxy-Authorization, with a Basic challenge', async () => {
    const res = await exchange(connectReq('registry.npmjs.org:443'));
    expect(res).toMatch(/^HTTP\/1\.1 407 /);
    expect(res).toMatch(/Proxy-Authenticate: Basic realm="mergecrew-egress"/);
    expect(denied()[0]).toMatchObject({ reason: 'auth_missing', host: 'registry.npmjs.org' });
    expect(cap.lookups).toEqual([]);
  });

  it('407 for a credential signed with another secret', async () => {
    const res = await exchange(
      connectReq(
        'registry.npmjs.org:443',
        basic(credential(['registry.npmjs.org'], { secret: 'b'.repeat(64) })),
      ),
    );
    expect(res).toMatch(/^HTTP\/1\.1 407 /);
    expect(denied()[0]).toMatchObject({ reason: 'bad_signature' });
  });

  it('407 for an expired credential', async () => {
    const res = await exchange(
      connectReq(
        'registry.npmjs.org:443',
        basic(credential(['registry.npmjs.org'], { exp: NOW / 1000 - 1 })),
      ),
    );
    expect(res).toMatch(/^HTTP\/1\.1 407 /);
    expect(denied()[0]).toMatchObject({ reason: 'expired' });
  });

  it('407 for a tampered credential (hosts widened)', async () => {
    const token = credential(['registry.npmjs.org']);
    const [v, , sig] = token.split('.');
    const widened = Buffer.from(JSON.stringify({ hosts: ['*'], exp: NOW / 1000 + 600 })).toString(
      'base64url',
    );
    const res = await exchange(
      connectReq('not-allowed.example:443', basic(`${v}.${widened}.${sig}`)),
    );
    expect(res).toMatch(/^HTTP\/1\.1 407 /);
    expect(denied()[0]).toMatchObject({ reason: 'bad_signature' });
  });

  it('407 when the proxy has no secret configured', async () => {
    await new Promise<void>((r) => proxy.close(() => r()));
    await startProxy({ secret: undefined });
    const res = await exchange(
      connectReq('registry.npmjs.org:443', basic(credential(['registry.npmjs.org']))),
    );
    expect(res).toMatch(/^HTTP\/1\.1 407 /);
    expect(denied()[0]).toMatchObject({ reason: 'not_configured' });
  });

  it('400 for two Proxy-Authorization headers', async () => {
    const auth = basic(credential(['registry.npmjs.org']));
    const res = await exchange(connectReq('registry.npmjs.org:443', auth + auth));
    expect(res).toMatch(/^HTTP\/1\.1 400 /);
  });

  it('reads the credential from the password, or a bare user name', () => {
    const b = (s: string) => `Basic ${Buffer.from(s).toString('base64')}`;
    expect(credentialFromProxyAuthorization(b('mergecrew:tok'))).toBe('tok');
    expect(credentialFromProxyAuthorization(b('tok:'))).toBe('tok');
    expect(credentialFromProxyAuthorization(b('tok'))).toBe('tok');
    expect(credentialFromProxyAuthorization('Bearer tok')).toBeNull();
    expect(credentialFromProxyAuthorization(undefined)).toBeNull();
  });
});

describe('host and port', () => {
  it('403 for a host outside the credential, with the audit fields', async () => {
    const res = await exchange(
      connectReq('not-allowed.example:443', basic(credential(['registry.npmjs.org']))),
    );
    expect(res).toMatch(/^HTTP\/1\.1 403 /);
    expect(res).toMatch(/runner\.egress\.allow/);
    expect(denied()[0]).toMatchObject({
      reason: 'host',
      host: 'not-allowed.example',
      port: 443,
      runId: 'run-1',
      stepId: 'step-1',
      projectId: 'proj-1',
    });
    expect(cap.lookups).toEqual([]);
    expect(cap.connects).toEqual([]);
  });

  it('403 for a port that is not allowed', async () => {
    const res = await exchange(
      connectReq('registry.npmjs.org:22', basic(credential(['registry.npmjs.org']))),
    );
    expect(res).toMatch(/^HTTP\/1\.1 403 /);
    expect(denied()[0]).toMatchObject({ reason: 'port' });
  });

  it('400 for a malformed CONNECT target', async () => {
    const res = await exchange(
      connectReq('registry.npmjs.org', basic(credential(['registry.npmjs.org']))),
    );
    expect(res).toMatch(/^HTTP\/1\.1 400 /);
  });

  it('400 for an origin-form request (not a proxy request)', async () => {
    const res = await exchange(`GET / HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n`);
    expect(res).toMatch(/^HTTP\/1\.1 400 /);
  });
});

describe('address checks (SSRF)', () => {
  it.each([
    ['internal.example', 'private'],
    ['mixed.example', 'private'],
    ['mapped.example', 'loopback'],
    ['meta.example', 'metadata'],
    ['cgnat.example', 'cgnat'],
    ['ula.example', 'unique-local'],
  ])('403 when %s resolves to %s space', async (host, reason) => {
    const res = await exchange(connectReq(`${host}:443`, basic(credential(['*']))));
    expect(res).toMatch(/^HTTP\/1\.1 403 /);
    expect(denied()[0]).toMatchObject({ reason, host });
    expect(cap.connects).toEqual([]);
  });

  it.each([
    ['169.254.169.254:80', 'metadata'],
    ['127.0.0.1:443', 'loopback'],
    ['2130706433:443', 'loopback'],
    ['[::1]:443', 'loopback'],
    ['[::ffff:10.0.0.1]:443', 'private'],
    ['[fe80::1]:443', 'link-local'],
    ['10.0.0.1:443', 'private'],
    ['localhost:443', 'loopback'],
    ['metadata.google.internal:80', 'metadata'],
  ])(
    '403 for the IP literal or internal name %s even when allowlisted',
    async (authority, reason) => {
      const res = await exchange(connectReq(authority, basic(credential(['*']))));
      expect(res).toMatch(/^HTTP\/1\.1 403 /);
      expect(denied()[0]).toMatchObject({ reason });
      expect(cap.lookups).toEqual([]);
      expect(cap.connects).toEqual([]);
    },
  );

  it('allows an operator-listed private host that the credential allows', async () => {
    await new Promise<void>((r) => proxy.close(() => r()));
    await startProxy({ privateHosts: ['mirror.internal'] });
    const res = await exchange(
      `GET http://mirror.internal/x HTTP/1.1\r\nHost: mirror.internal\r\n${basic(credential(['mirror.internal']))}\r\n`,
    );
    expect(res).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(cap.connects).toEqual([{ address: '10.9.9.9', port: 80 }]);
  });

  it('502 when the host does not resolve', async () => {
    const res = await exchange(connectReq('nxdomain.example:443', basic(credential(['*']))));
    expect(res).toMatch(/^HTTP\/1\.1 502 /);
    expect(denied()[0]).toMatchObject({ reason: 'resolution' });
  });

  it('resolveVetted classifies every address and orders IPv4 first', async () => {
    const r = await resolveVetted('registry.npmjs.org', [], async () => DNS['registry.npmjs.org']!);
    expect(r).toEqual({
      ok: true,
      addresses: [
        { address: PUBLIC_V4, family: 4 },
        { address: PUBLIC_V6, family: 6 },
      ],
    });
    expect(
      await resolveVetted('x', [], async () => [{ address: '::ffff:169.254.169.254', family: 6 }]),
    ).toEqual({
      ok: false,
      reason: 'metadata',
    });
    expect(
      await resolveVetted('x', [], async () => [{ address: '64:ff9b::a00:1', family: 6 }]),
    ).toEqual({
      ok: false,
      reason: 'private',
    });
    expect(await resolveVetted('x', [], async () => [{ address: '224.0.0.1', family: 4 }])).toEqual(
      {
        ok: false,
        reason: 'multicast',
      },
    );
    expect(await resolveVetted('x', [], async () => [{ address: '0.0.0.0', family: 4 }])).toEqual({
      ok: false,
      reason: 'unspecified',
    });
  });
});

describe('allowed', () => {
  it('200 CONNECT tunnels to the checked address, resolving once, early bytes included', async () => {
    const token = credential(['*.npmjs.org']);
    const reply = await new Promise<string>((resolve, reject) => {
      const s = net.connect(proxyPort, '127.0.0.1', () => {
        // Client hello sent right behind the CONNECT head.
        s.write(connectReq('registry.npmjs.org:443', basic(token)) + 'early');
      });
      let buf = '';
      s.on('data', (b) => {
        buf += b.toString('latin1');
        if (buf.includes('echo:early') && !buf.includes('echo:later')) s.write('later');
        if (buf.includes('echo:later')) {
          s.end();
          resolve(buf);
        }
      });
      s.on('error', reject);
    });
    expect(reply.startsWith('HTTP/1.1 200 Connection Established\r\n\r\n')).toBe(true);
    expect(cap.lookups).toEqual(['registry.npmjs.org']);
    // IPv4 first; never the second lookup a client-side resolve would do.
    expect(cap.connects).toEqual([{ address: PUBLIC_V4, port: 443 }]);
    expect(cap.logs.find((l) => l.event === 'egress.allowed')).toMatchObject({
      method: 'CONNECT',
      host: 'registry.npmjs.org',
      port: 443,
      ip: PUBLIC_V4,
      runId: 'run-1',
      stepId: 'step-1',
    });
    // Nothing reached the upstream but the tunnelled bytes.
    expect(Buffer.concat(upstreamReceived).toString()).toBe('earlylater');
  });

  it('falls back to the next checked address when one is unreachable', async () => {
    await new Promise<void>((r) => proxy.close(() => r()));
    await startProxy();
    DNS['v6first.example'] = [
      { address: PUBLIC_V6, family: 6 },
      { address: '93.184.216.35', family: 4 },
    ];
    const s = net.connect(proxyPort, '127.0.0.1');
    s.write(connectReq('v6first.example:443', basic(credential(['v6first.example']))));
    const head = await new Promise<string>((resolve) =>
      s.once('data', (b) => resolve(b.toString())),
    );
    s.destroy();
    expect(head).toMatch(/^HTTP\/1\.1 200 /);
    expect(cap.connects[0]).toEqual({ address: '93.184.216.35', port: 443 });
  });

  it('forwards one plain HTTP request without the credential, in origin form', async () => {
    const token = credential(['files.pythonhosted.org']);
    const res = await exchange(
      `GET http://files.pythonhosted.org/simple/?a=1 HTTP/1.1\r\nHost: evil.example\r\nUser-Agent: pip\r\nProxy-Connection: keep-alive\r\n${basic(token)}\r\n`,
    );
    expect(res).toMatch(/^HTTP\/1\.1 200 OK/);
    const sent = Buffer.concat(upstreamReceived).toString('latin1');
    expect(sent.startsWith('GET /simple/?a=1 HTTP/1.1\r\nHost: files.pythonhosted.org\r\n')).toBe(
      true,
    );
    expect(sent).toMatch(/User-Agent: pip\r\n/);
    expect(sent).toMatch(/Connection: close\r\n\r\n$/);
    expect(sent).not.toMatch(/Proxy-Authorization|Proxy-Connection|evil\.example/i);
  });
});
