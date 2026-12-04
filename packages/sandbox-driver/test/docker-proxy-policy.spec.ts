/**
 * The Docker API proxy's allowlist in docker-compose.prod.yml, evaluated
 * the way wollomatic/socket-proxy does: per HTTP method, each
 * `-allow<METHOD>=<regex>` is compiled as `^<regex>$` and matched against
 * the request path only (never the query string). A method with no rule
 * gets 405, a path no rule matches gets 403.
 *
 * The real-daemon check of the same rules is described in
 * docs/03-infrastructure/37-runner-docker-sock-security.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** docker-compose.prod.yml at the repo root, found from the working directory. */
function composeFile(): string {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'docker-compose.prod.yml');
    if (existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) throw new Error('docker-compose.prod.yml not found');
  }
}

const COMPOSE = composeFile();

/** `-allow<METHOD>=<regex>` lines of the docker-proxy service's command. */
function proxyRules(): Map<string, string[]> {
  const text = readFileSync(COMPOSE, 'utf8');
  const start = text.indexOf('\n  docker-proxy:\n');
  expect(start).toBeGreaterThan(0);
  // The service block ends at the next top-level service key.
  const rest = text.slice(start + 1);
  const end = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const block = end === -1 ? rest : rest.slice(0, end);
  const rules = new Map<string, string[]>();
  for (const m of block.matchAll(
    /^\s+- -allow(GET|HEAD|POST|PUT|PATCH|DELETE|CONNECT|TRACE|OPTIONS)=(.+)$/gm,
  )) {
    const method = m[1]!;
    rules.set(method, [...(rules.get(method) ?? []), m[2]!.trim()]);
  }
  return rules;
}

const RULES = proxyRules();
const COMPILED = new Map(
  [...RULES].map(([method, res]) => [method, res.map((r) => new RegExp(`^${r}$`))]),
);

/** The proxy's answer for a request: 200 (forwarded), 403 or 405. */
function verdict(method: string, url: string): 200 | 403 | 405 {
  const res = COMPILED.get(method);
  if (!res) return 405;
  // Go's r.URL.Path: the percent-decoded path, query dropped, dot
  // segments left as sent.
  const path = decodeURIComponent(url.split('?')[0]!);
  return res.some((r) => r.test(path)) ? 200 : 403;
}

const V = '/v1.47';
const SANDBOX = `mergecrew-${randomUUID()}-${randomUUID().slice(0, 8)}`;
const CONTAINER_ID = 'f'.repeat(64);
const EXEC_ID = 'e'.repeat(64);

describe('Docker API proxy allowlist (docker-compose.prod.yml)', () => {
  it('has rules, none of them with a top-level alternation that would escape the ^…$ anchors', () => {
    expect(RULES.size).toBeGreaterThan(0);
    for (const res of RULES.values()) {
      for (const r of res) {
        let depth = 0;
        for (const ch of r) {
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
          else if (ch === '|') expect(depth, `top-level | in ${r}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it('allows every call the sandbox driver makes, on sandbox names', () => {
    for (const [method, url] of [
      ['HEAD', '/_ping'],
      ['GET', '/_ping'],
      ['GET', `${V}/version`],
      ['POST', `${V}/containers/create?name=${SANDBOX}`],
      ['POST', `${V}/containers/${SANDBOX}/start`],
      ['POST', `${V}/containers/${SANDBOX}/exec`],
      ['POST', `${V}/exec/${EXEC_ID}/start`],
      ['GET', `${V}/exec/${EXEC_ID}/json`],
      ['GET', `${V}/containers/${SANDBOX}/json`],
      ['POST', `${V}/containers/${SANDBOX}/kill`],
      ['DELETE', `${V}/containers/${SANDBOX}?force=1`],
      ['DELETE', `${V}/containers/${SANDBOX}`],
      ['POST', `${V}/images/create?fromImage=docker.io%2Flibrary%2Fnode&tag=22`],
    ] as const) {
      expect([method, url, verdict(method, url)]).toEqual([method, url, 200]);
    }
  });

  it('refuses listing containers, whatever the filters', () => {
    const filters = encodeURIComponent(JSON.stringify({ label: ['mergecrew.runId'] }));
    expect(verdict('GET', `${V}/containers/json`)).toBe(403);
    expect(verdict('GET', `${V}/containers/json?all=1&filters=${filters}`)).toBe(403);
    expect(verdict('GET', '/containers/json?all=1')).toBe(403);
  });

  it('refuses every per-container call on a bare id or a non-sandbox name', () => {
    const others = [
      CONTAINER_ID,
      CONTAINER_ID.slice(0, 12),
      'mergecrew-api',
      'mergecrew-redis',
      'mergecrew-docker-proxy',
      'mergecrew-runner',
      `${SANDBOX}x`,
      `x${SANDBOX}`,
      `mergecrew-not-a-uuid-${'a'.repeat(8)}`,
    ];
    for (const target of others) {
      for (const [method, suffix] of [
        ['POST', '/start'],
        ['POST', '/restart'],
        ['POST', '/unpause'],
        ['POST', '/exec'],
        ['POST', '/kill'],
        ['POST', '/attach'],
        ['POST', '/update'],
        ['POST', '/rename?name=x'],
        ['POST', '/wait'],
        ['GET', '/json'],
        ['GET', '/logs'],
        ['GET', '/archive?path=/'],
        ['PUT', '/archive?path=/'],
        ['GET', '/export'],
        ['DELETE', ''],
      ] as const) {
        const url = `${V}/containers/${target}${suffix}`;
        expect([method, url, verdict(method, url)]).not.toEqual([method, url, 200]);
      }
    }
  });

  it('refuses sandbox-name lookalikes that try to reach another container', () => {
    for (const url of [
      `${V}/containers/${SANDBOX}/../mergecrew-api/start`,
      `${V}/containers/${SANDBOX}%2F..%2Fmergecrew-api/start`,
      `${V}/containers/${SANDBOX}/start/../../mergecrew-api/start`,
    ]) {
      expect([url, verdict('POST', url)]).toEqual([url, 403]);
    }
  });

  it('allows image pulls only, never pushes, loads, tags or builds', () => {
    for (const [method, url] of [
      ['POST', `${V}/build`],
      ['POST', `${V}/images/load`],
      ['POST', `${V}/images/node/push`],
      ['POST', `${V}/images/node/tag?repo=x`],
      ['DELETE', `${V}/images/node`],
      ['GET', `${V}/images/json`],
      ['GET', `${V}/images/node/json`],
      ['GET', `${V}/images/get`],
      ['POST', `${V}/images/prune`],
    ] as const) {
      expect([method, url, verdict(method, url)]).not.toEqual([method, url, 200]);
    }
  });

  it('cannot tell which image a pull names: the query string is invisible to it', () => {
    // Both reach the daemon. The registry allowlist is the sandbox
    // driver's job (imageAllowed, checked before any Docker call; see
    // docker-driver.spec.ts and sandbox-limits.spec.ts).
    expect(verdict('POST', `${V}/images/create?fromImage=node&tag=22`)).toBe(200);
    expect(verdict('POST', `${V}/images/create?fromImage=evil.example.com%2Fx&tag=1`)).toBe(200);
  });

  it('refuses everything else on the Docker API', () => {
    for (const [method, url] of [
      ['GET', `${V}/info`],
      ['GET', `${V}/events`],
      ['GET', `${V}/system/df`],
      ['POST', `${V}/containers/prune`],
      ['POST', `${V}/volumes/create`],
      ['GET', `${V}/volumes`],
      ['POST', `${V}/networks/create`],
      ['GET', `${V}/networks`],
      ['POST', `${V}/networks/bridge/connect`],
      ['GET', `${V}/plugins`],
      ['POST', `${V}/swarm/init`],
      ['GET', `${V}/secrets`],
      ['POST', `${V}/session`],
      ['POST', `${V}/auth`],
      ['GET', `${V}/exec/${EXEC_ID}x/json`],
      ['PUT', `${V}/containers/${SANDBOX}/archive?path=/`],
    ] as const) {
      expect([method, url, verdict(method, url)]).not.toEqual([method, url, 200]);
    }
  });
});
