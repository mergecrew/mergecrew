import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  DEFAULT_EGRESS_PROXY_URL,
  egressProxyEnv,
  hostMatchesAllowlist,
  normalizeEgressHosts,
  parseEgressProxyUrl,
  sandboxEgressFromEnv,
  signEgressCredential,
  verifyEgressCredential,
} from '../src/egress.js';
import { sandboxNetworksFromEnv } from '../src/sandbox-settings.js';

const SECRET = 's'.repeat(40);
const NOW = Date.UTC(2026, 5, 1);
const claims = {
  hosts: ['registry.npmjs.org', '*.pypi.org'],
  exp: NOW / 1000 + 60,
  runId: 'run',
  stepId: 'step',
  projectId: 'proj',
  organizationId: 'org',
};

describe('egress credential', () => {
  it('round-trips the claims', () => {
    const token = signEgressCredential(claims, SECRET);
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(verifyEgressCredential(token, SECRET, NOW)).toEqual({ ok: true, claims });
  });

  it('rejects a wrong secret', () => {
    const token = signEgressCredential(claims, SECRET);
    expect(verifyEgressCredential(token, 't'.repeat(40), NOW)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects a tampered payload or signature', () => {
    const token = signEgressCredential(claims, SECRET);
    const [v, payload, sig] = token.split('.') as [string, string, string];
    const widened = Buffer.from(JSON.stringify({ ...claims, hosts: ['*'] })).toString('base64url');
    expect(verifyEgressCredential(`${v}.${widened}.${sig}`, SECRET, NOW)).toMatchObject({
      reason: 'bad_signature',
    });
    const later = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 3600 })).toString(
      'base64url',
    );
    expect(verifyEgressCredential(`${v}.${later}.${sig}`, SECRET, NOW)).toMatchObject({
      reason: 'bad_signature',
    });
    const flipped = sig.slice(0, -2) + (sig.endsWith('A') ? 'BB' : 'AA');
    expect(verifyEgressCredential(`${v}.${payload}.${flipped}`, SECRET, NOW)).toMatchObject({
      reason: 'bad_signature',
    });
    expect(
      verifyEgressCredential(`${v}.${payload}.${sig.slice(0, 10)}`, SECRET, NOW),
    ).toMatchObject({
      reason: 'bad_signature',
    });
  });

  it('rejects an expired credential', () => {
    const token = signEgressCredential({ ...claims, exp: NOW / 1000 }, SECRET);
    expect(verifyEgressCredential(token, SECRET, NOW)).toEqual({ ok: false, reason: 'expired' });
    expect(verifyEgressCredential(token, SECRET, NOW - 1000).ok).toBe(true);
  });

  it.each([
    '',
    'v1',
    'v1.a',
    'v2.a.b',
    'v1.a.b.c',
    'v1.@@.b',
    'v1.a.b',
    `v1.${'a'.repeat(20000)}.b`,
  ])('rejects the malformed token %j', (token) => {
    const r = verifyEgressCredential(token, SECRET, NOW);
    expect(r.ok).toBe(false);
  });

  it.each([
    [{}],
    [{ hosts: 'registry.npmjs.org', exp: NOW / 1000 + 60 }],
    [{ hosts: [1], exp: NOW / 1000 + 60 }],
    [{ hosts: [''], exp: NOW / 1000 + 60 }],
    [{ hosts: ['a'], exp: 'later' }],
    [{ hosts: Array.from({ length: 300 }, (_, i) => `h${i}.example`), exp: NOW / 1000 + 60 }],
    [{ hosts: ['a'], exp: NOW / 1000 + 60, runId: 42 }],
    [[1, 2]],
  ])('rejects a correctly signed payload with the wrong shape: %j', (body) => {
    // Same MAC construction as the signer, to get past the signature check.
    const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
    const sig = createHmac('sha256', SECRET)
      .update(`mergecrew-egress-credential.v1.${payload}`)
      .digest('base64url');
    expect(verifyEgressCredential(`v1.${payload}.${sig}`, SECRET, NOW)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('refuses to sign without a secret, and verify fails closed without one', () => {
    expect(() => signEgressCredential(claims, '')).toThrow();
    const token = signEgressCredential(claims, SECRET);
    expect(verifyEgressCredential(token, '', NOW).ok).toBe(false);
  });
});

describe('hostMatchesAllowlist / normalizeEgressHosts', () => {
  it('matches like the skill layer', () => {
    expect(hostMatchesAllowlist('REGISTRY.npmjs.org', ['registry.npmjs.org'])).toBe(true);
    expect(hostMatchesAllowlist('x.pypi.org', ['*.pypi.org'])).toBe(true);
    expect(hostMatchesAllowlist('pypi.org', ['*.pypi.org'])).toBe(false);
    expect(hostMatchesAllowlist('', ['*'])).toBe(false);
  });

  it('normalises and de-duplicates', () => {
    expect(
      normalizeEgressHosts([' Registry.npmjs.org ', 'registry.npmjs.org.', '', 'pypi.org']),
    ).toEqual(['registry.npmjs.org', 'pypi.org']);
  });
});

describe('egressProxyEnv', () => {
  it('points every common client at the proxy with the credential as the password', () => {
    const env = egressProxyEnv('http://runner-egress-proxy:3128', 'v1.abc.def');
    const url = 'http://mergecrew:v1.abc.def@runner-egress-proxy:3128';
    for (const k of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'http_proxy',
      'https_proxy',
      'npm_config_proxy',
      'npm_config_https_proxy',
      'YARN_HTTP_PROXY',
      'YARN_HTTPS_PROXY',
    ]) {
      expect(env[k]).toBe(url);
    }
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
  });
});

describe('sandboxEgressFromEnv', () => {
  it('is off by default', () => {
    expect(sandboxEgressFromEnv({})).toEqual({ mode: 'off', notes: [] });
  });

  it('uses the proxy when the network and the secret are set', () => {
    expect(
      sandboxEgressFromEnv({
        RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox',
        RUNNER_EGRESS_PROXY_SECRET: SECRET,
      }),
    ).toEqual({
      mode: 'proxy',
      network: 'mergecrew-sandbox',
      proxyUrl: DEFAULT_EGRESS_PROXY_URL,
      secret: SECRET,
      notes: [],
    });
  });

  it('stays off with the network but no secret (the compose default)', () => {
    expect(sandboxEgressFromEnv({ RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox' })).toEqual({
      mode: 'off',
      notes: [],
    });
  });

  it('notes a secret without a network', () => {
    const s = sandboxEgressFromEnv({ RUNNER_EGRESS_PROXY_SECRET: SECRET });
    expect(s.mode).toBe('off');
    expect(s.notes.join()).toMatch(/RUNNER_SANDBOX_NETWORK/);
  });

  it('keeps the deprecated egress network working, with a note', () => {
    const s = sandboxEgressFromEnv({
      RUNNER_EGRESS_NETWORK: 'mergecrew-egress',
      RUNNER_DNS_RESOLVER: '172.30.0.53',
    });
    expect(s).toMatchObject({
      mode: 'network',
      network: 'mergecrew-egress',
      dnsResolver: '172.30.0.53',
    });
    expect(s.notes.join()).toMatch(/deprecated/);
  });

  it('prefers the proxy over the deprecated network', () => {
    const s = sandboxEgressFromEnv({
      RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox',
      RUNNER_EGRESS_PROXY_SECRET: SECRET,
      RUNNER_EGRESS_NETWORK: 'mergecrew-egress',
    });
    expect(s.mode).toBe('proxy');
    expect(s.notes.join()).toMatch(/RUNNER_EGRESS_NETWORK is deprecated and ignored/);
  });

  it.each([
    [{ RUNNER_EGRESS_PROXY_SECRET: 'short' }, /at least 32/],
    [{ RUNNER_SANDBOX_NETWORK: 'host' }, /user-defined Docker network/],
    [{ RUNNER_SANDBOX_NETWORK: 'none' }, /user-defined Docker network/],
    [{ RUNNER_SANDBOX_NETWORK: 'container:abc' }, /user-defined Docker network/],
    [{ RUNNER_SANDBOX_NETWORK: 'same', RUNNER_EGRESS_NETWORK: 'same' }, /same network/],
    [{ RUNNER_EGRESS_PROXY_URL: 'https://proxy:3128' }, /http:\/\/host:port/],
    [{ RUNNER_EGRESS_PROXY_URL: 'http://u:p@proxy:3128' }, /http:\/\/host:port/],
    [{ RUNNER_EGRESS_PROXY_URL: 'http://proxy:3128/x' }, /http:\/\/host:port/],
  ])('throws on %j', (env, msg) => {
    expect(() => sandboxEgressFromEnv(env)).toThrow(msg);
  });

  it('parseEgressProxyUrl keeps host and port only', () => {
    expect(parseEgressProxyUrl('http://egress:8080/')).toBe('http://egress:8080');
  });
});

describe('sandboxNetworksFromEnv', () => {
  it('allows the sandbox network and the deprecated egress network', () => {
    expect(sandboxNetworksFromEnv({})).toEqual(['none']);
    expect(sandboxNetworksFromEnv({ RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox' })).toEqual([
      'none',
      'mergecrew-sandbox',
    ]);
    expect(
      sandboxNetworksFromEnv({
        RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox',
        RUNNER_EGRESS_NETWORK: 'legacy',
      }),
    ).toEqual(['none', 'mergecrew-sandbox', 'legacy']);
  });
});
