/**
 * The Docker API proxies in docker-compose.prod.yml.
 *
 * The path allowlist of `docker-proxy` is evaluated the way
 * wollomatic/socket-proxy does: per HTTP method, each
 * `-allow<METHOD>=<regex>` is compiled as `^<regex>$` and matched against
 * the request path only (never the query string). A method with no rule
 * gets 405, a path no rule matches gets 403.
 *
 * The wiring checks read the compose file as YAML: the runner reaches
 * Docker only through `docker-policy`, `docker-policy` only through
 * `docker-proxy`, and the two services enforcing the sandbox policy
 * read the same settings. The body and query checks themselves are
 * tested in apps/docker-policy-proxy.
 *
 * The real-daemon check of the same rules is described in
 * docs/runners.md#docker-api-proxy.
 */
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { SANDBOX_NAME_PATTERN } from '../src/run-args-policy.js';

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
      ['POST', `${V}/containers/${SANDBOX}/attach?stream=1&stdout=1`],
      ['POST', `${V}/containers/${SANDBOX}/wait`],
      ['GET', `${V}/containers/${SANDBOX}/logs?follow=1&stdout=1`],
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

  it('leaves the image of a pull to docker-policy: the query string is invisible to it', () => {
    // Both pass the path rules. docker-policy checks the registry first
    // (apps/docker-policy-proxy), and the sandbox driver before any
    // Docker call (imageAllowed).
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

// --- Wiring --------------------------------------------------------------

type Service = {
  user?: string;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  privileged?: boolean;
  networks?: string[];
  volumes?: string[];
  command?: string[];
  environment?: Record<string, string | null>;
  healthcheck?: { test?: string[] };
  depends_on?: Record<string, { condition: string }>;
};
const DOC = parse(readFileSync(COMPOSE, 'utf8'), { merge: true }) as {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; name?: string } | null>;
  'x-env-sandbox-policy': Record<string, string | null>;
};
const SERVICES = DOC.services;
const members = (network: string) =>
  Object.entries(SERVICES)
    .filter(([, s]) => (s.networks ?? []).includes(network))
    .map(([name]) => name)
    .sort();

describe('Docker API wiring (docker-compose.prod.yml)', () => {
  it('the runner talks to docker-policy, docker-policy to docker-proxy, and only docker-proxy holds the socket', () => {
    expect(SERVICES.runner!.environment!.DOCKER_HOST).toBe('tcp://docker-policy:2375');
    expect(SERVICES['docker-policy']!.environment!.DOCKER_POLICY_UPSTREAM).toBe(
      'tcp://docker-proxy:2375',
    );
    const withSocket = Object.entries(SERVICES)
      .filter(([, s]) => (s.volumes ?? []).some((v) => v.includes('docker.sock')))
      .map(([name]) => name);
    expect(withSocket).toEqual(['docker-proxy']);
  });

  it('each hop is a private network with exactly its two members', () => {
    expect(members('docker-api')).toEqual(['docker-policy', 'runner']);
    expect(members('docker-upstream')).toEqual(['docker-policy', 'docker-proxy']);
    expect(DOC.networks['docker-api']?.internal).toBe(true);
    expect(DOC.networks['docker-upstream']?.internal).toBe(true);
    expect(SERVICES['docker-proxy']!.networks).toEqual(['docker-upstream']);
  });

  it('each proxy accepts connections from its one client only', () => {
    expect(SERVICES['docker-proxy']!.command).toContain('-allowfrom=docker-policy');
    expect(SERVICES['docker-policy']!.environment!.DOCKER_POLICY_ALLOW_FROM).toBe('runner');
  });

  it('docker-policy runs hardened, as its own uid, with a healthcheck', () => {
    const s = SERVICES['docker-policy']!;
    expect(s.read_only).toBe(true);
    expect(s.cap_drop).toEqual(['ALL']);
    expect(s.cap_add).toBeUndefined();
    expect(s.privileged).toBeUndefined();
    expect(s.security_opt).toContain('no-new-privileges:true');
    expect(s.user).toMatch(/^[1-9][0-9]+:[1-9][0-9]+$/);
    const others = Object.entries(SERVICES)
      .filter(([name]) => name !== 'docker-policy')
      .map(([, svc]) => svc.user);
    expect(others).not.toContain(s.user);
    expect(s.volumes).toBeUndefined();
    expect(s.healthcheck?.test?.join(' ')).toContain('/_policy/healthz');
    expect(SERVICES.runner!.depends_on?.['docker-policy']?.condition).toBe('service_healthy');
  });

  it('sandboxes must run as the runner uid', () => {
    expect(SERVICES['docker-policy']!.environment!.DOCKER_POLICY_SANDBOX_USER).toBe(
      SERVICES.runner!.user,
    );
  });

  it('sandboxes with egress share an internal network with the egress proxy only', () => {
    const shared = DOC['x-env-sandbox-policy'];
    expect(DOC.networks.sandbox).toEqual({ name: shared.RUNNER_SANDBOX_NETWORK, internal: true });
    expect(members('sandbox')).toEqual(['runner-egress-proxy']);
    // The proxy's way out is its own network: not the one the api,
    // database and Redis clients are on.
    expect(members('egress')).toEqual(['runner-egress-proxy']);
    expect(DOC.networks.egress?.internal).toBeFalsy();
    expect(SERVICES['runner-egress-proxy']!.networks).toEqual(['sandbox', 'egress']);
    // Same secret on both sides.
    expect(SERVICES.runner!.environment).toHaveProperty('RUNNER_EGRESS_PROXY_SECRET');
    expect(SERVICES['runner-egress-proxy']!.environment).toHaveProperty(
      'RUNNER_EGRESS_PROXY_SECRET',
    );
  });

  it('the runner and docker-policy read the same sandbox settings', () => {
    const shared = DOC['x-env-sandbox-policy'];
    expect(Object.keys(shared).sort()).toEqual(
      [
        'RUNNER_CACHE_ROOT',
        'RUNNER_DEFAULT_IMAGE',
        'RUNNER_EGRESS_NETWORK',
        'RUNNER_OCI_RUNTIME',
        'RUNNER_SANDBOX_IMAGE_REGISTRIES',
        'RUNNER_SANDBOX_MAX_CPU',
        'RUNNER_SANDBOX_MAX_MEMORY',
        'RUNNER_SANDBOX_MAX_PIDS',
        'RUNNER_SANDBOX_NETWORK',
        'RUNNER_WORKSPACE_ROOT',
      ].sort(),
    );
    for (const [key, value] of Object.entries(shared)) {
      expect([key, SERVICES.runner!.environment![key]]).toEqual([key, value]);
      expect([key, SERVICES['docker-policy']!.environment![key]]).toEqual([key, value]);
    }
  });

  it('docker-proxy allows bind mounts from the same two trees docker-policy does', () => {
    const shared = DOC['x-env-sandbox-policy'];
    expect(SERVICES['docker-proxy']!.command).toContain(
      `-allowbindmountfrom=${shared.RUNNER_WORKSPACE_ROOT},${shared.RUNNER_CACHE_ROOT}`,
    );
  });

  it('the sandbox name in the path rules is the one docker-policy requires on create', () => {
    const rule = RULES.get('DELETE')![0]!;
    const inner = rule.replace('(/v1\\.[0-9]+)?/containers/', '');
    expect(`^${inner}$`).toBe(SANDBOX_NAME_PATTERN.source);
  });
});
