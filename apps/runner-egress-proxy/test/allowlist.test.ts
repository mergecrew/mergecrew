import { describe, expect, it } from 'vitest';
import {
  hostMatchesAllowlist,
  parseAbsoluteHttp,
  parseAuthority,
  parseHostList,
  parsePortList,
} from '../src/allowlist.js';

describe('hostMatchesAllowlist', () => {
  it('an empty list allows nothing', () => {
    expect(hostMatchesAllowlist('example.com', [])).toBe(false);
  });

  it('matches exact names, case-insensitively, ignoring a trailing dot', () => {
    expect(hostMatchesAllowlist('Registry.NPMJS.org', ['registry.npmjs.org'])).toBe(true);
    expect(hostMatchesAllowlist('registry.npmjs.org.', ['registry.npmjs.org'])).toBe(true);
    expect(hostMatchesAllowlist('registry.npmjs.org.evil.test', ['registry.npmjs.org'])).toBe(
      false,
    );
    expect(hostMatchesAllowlist('xregistry.npmjs.org', ['registry.npmjs.org'])).toBe(false);
  });

  it('a wildcard matches strict subdomains only', () => {
    expect(hostMatchesAllowlist('files.pypi.org', ['*.pypi.org'])).toBe(true);
    expect(hostMatchesAllowlist('a.b.pypi.org', ['*.pypi.org'])).toBe(true);
    expect(hostMatchesAllowlist('pypi.org', ['*.pypi.org'])).toBe(false);
    expect(hostMatchesAllowlist('evilpypi.org', ['*.pypi.org'])).toBe(false);
  });

  it('`*` matches any host (the address checks still apply)', () => {
    expect(hostMatchesAllowlist('example.com', ['*'])).toBe(true);
  });
});

describe('parseAuthority', () => {
  it('parses host:port', () => {
    expect(parseAuthority('Registry.npmjs.org:443')).toEqual({
      host: 'registry.npmjs.org',
      port: 443,
    });
  });

  it('parses bracketed IPv6', () => {
    expect(parseAuthority('[::1]:443')).toEqual({ host: '::1', port: 443 });
    expect(parseAuthority('[::ffff:10.0.0.1]:80')).toEqual({ host: '::ffff:10.0.0.1', port: 80 });
  });

  it.each([
    'example.com',
    'example.com:',
    'example.com:0',
    'example.com:65536',
    'example.com:44a',
    '::1:443',
    '[::1]443',
    'user@example.com:443',
    'example.com/x:443',
    ':443',
  ])('refuses %s', (raw) => {
    expect(parseAuthority(raw)).toBeNull();
  });
});

describe('parseAbsoluteHttp', () => {
  it('parses an absolute http URL into host, port and origin-form path', () => {
    expect(parseAbsoluteHttp('http://Example.com/a/b?c=1')).toEqual({
      host: 'example.com',
      port: 80,
      path: '/a/b?c=1',
    });
    expect(parseAbsoluteHttp('http://example.com:8080')).toEqual({
      host: 'example.com',
      port: 8080,
      path: '/',
    });
  });

  it.each(['/relative', 'https://example.com/', 'http://user:pw@example.com/', 'ftp://x/'])(
    'refuses %s',
    (raw) => {
      expect(parseAbsoluteHttp(raw)).toBeNull();
    },
  );
});

describe('settings parsers', () => {
  it('parsePortList', () => {
    expect(parsePortList('443, 80,443')).toEqual([443, 80]);
    expect(() => parsePortList('443,https')).toThrow(/not a port/);
  });

  it('parseHostList', () => {
    expect(parseHostList(' Mirror.internal. ,,npm.corp ')).toEqual(['mirror.internal', 'npm.corp']);
    expect(parseHostList(undefined)).toEqual([]);
  });
});
