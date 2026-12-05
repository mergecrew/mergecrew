import { describe, expect, it } from 'vitest';
import { configFromEnv } from '../src/config.js';

describe('configFromEnv', () => {
  it('defaults: no secret (refuse everything), ports 443 and 80', () => {
    const c = configFromEnv({});
    expect(c.listenPort).toBe(3128);
    expect(c.proxy).toMatchObject({ secret: undefined, ports: [443, 80], privateHosts: [] });
  });

  it('reads the settings', () => {
    const c = configFromEnv({
      RUNNER_EGRESS_PROXY_SECRET: 'k'.repeat(64),
      RUNNER_EGRESS_PROXY_PORT: '8080',
      RUNNER_EGRESS_PROXY_ALLOWED_PORTS: '443',
      RUNNER_EGRESS_PROXY_PRIVATE_HOSTS: 'Mirror.Internal',
      RUNNER_EGRESS_PROXY_IDLE_TIMEOUT_MS: '1000',
    });
    expect(c.listenPort).toBe(8080);
    expect(c.proxy).toMatchObject({
      secret: 'k'.repeat(64),
      ports: [443],
      privateHosts: ['mirror.internal'],
      idleTimeoutMs: 1000,
    });
  });

  it.each([
    [{ RUNNER_EGRESS_PROXY_SECRET: 'short' }, /at least 32/],
    [{ RUNNER_EGRESS_PROXY_ALLOWED_PORTS: '443,ssh' }, /ALLOWED_PORTS/],
    [{ RUNNER_EGRESS_PROXY_ALLOWED_PORTS: ',' }, /lists no port/],
    [{ RUNNER_EGRESS_PROXY_PORT: '70000' }, /not a port/],
    [{ RUNNER_EGRESS_PROXY_CONNECT_TIMEOUT_MS: '-1' }, /positive integer/],
  ])('refuses %j', (env, msg) => {
    expect(() => configFromEnv(env)).toThrow(msg);
  });
});
