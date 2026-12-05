import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { execFileSync, execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DockerDriver, type SandboxHandle } from '@mergecrew/sandbox-driver';

/**
 * Sandbox egress through the runner egress proxy, against a real Docker
 * engine (docs/runners.md#network-egress):
 *
 *   - an internal network (`internal: true`) for the sandbox, a normal one
 *     for the proxy's way out, and the proxy on both;
 *   - a DockerDriver configured like the runner, so the sandbox gets the
 *     internal network and per-command proxy credentials.
 *
 * Shows that the sandbox can `npm view` through the proxy, can't reach a
 * host outside its list, can't reach anything directly (no route, no
 * DNS), and can't reach private addresses through the proxy.
 *
 * **Gate.** Like sandbox-containment.spec.ts: runs only with
 * `MERGECREW_DOCKER_E2E=1` and a reachable Docker engine, and needs
 * outbound internet for registry.npmjs.org. The proxy runs from the
 * built dist (`pnpm --filter @mergecrew/runner-egress-proxy... build`,
 * done here when missing) in a stock Node image, so no image build.
 */

const exec = promisify(execFile);
const IMAGE = process.env.MERGECREW_E2E_IMAGE ?? 'node:20-bookworm-slim';
const REPO = path.resolve(__dirname, '../../..');

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

const GATE = process.env.MERGECREW_DOCKER_E2E === '1' && dockerAvailable();

const SCENARIO_TIMEOUT_MS = 90_000;

/**
 * Probe run inside the sandbox: sends a CONNECT for argv[1] to the proxy
 * in HTTPS_PROXY (with its credential unless NOAUTH=1) and prints the
 * status line, or the connection error.
 */
const CONNECT_PROBE = `
const net = require('net');
const target = process.argv[1];
const u = new URL(process.env.HTTPS_PROXY);
const auth = Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64');
const head = 'CONNECT ' + target + ' HTTP/1.1\\r\\nHost: ' + target + '\\r\\n' +
  (process.env.NOAUTH === '1' ? '' : 'Proxy-Authorization: Basic ' + auth + '\\r\\n') + '\\r\\n';
const s = net.connect(Number(u.port), u.hostname, () => s.write(head));
s.once('data', (d) => { console.log(d.toString().split('\\r\\n')[0]); s.destroy(); });
s.on('error', (e) => console.log('ERR ' + e.code));
setTimeout(() => { console.log('TIMEOUT'); process.exit(0); }, 10000).unref();
`;

/** Direct connection (no proxy) to argv[1] host:port. */
const DIRECT_PROBE = `
const net = require('net');
const [host, port] = process.argv[1].split(':');
const s = net.connect(Number(port), host, () => { console.log('CONNECTED'); s.destroy(); });
s.on('error', (e) => console.log('ERR ' + e.code));
setTimeout(() => { console.log('TIMEOUT'); process.exit(0); }, 5000).unref();
`;

const DNS_PROBE = `
require('dns').lookup(process.argv[1], (e, a) => console.log(e ? 'ERR ' + e.code : 'RESOLVED ' + a));
`;

describe.skipIf(!GATE)('sandbox egress through the runner egress proxy (Docker)', () => {
  const id = randomBytes(4).toString('hex');
  const sandboxNet = `mc-e2e-sandbox-${id}`;
  const egressNet = `mc-e2e-egress-${id}`;
  const proxyName = `mc-e2e-egress-proxy-${id}`;
  const targetName = `mc-e2e-egress-target-${id}`;
  const secret = randomBytes(32).toString('hex');
  let driver: DockerDriver;
  let workspace: string;
  let handle: SandboxHandle;

  const docker = (...args: string[]) => exec('docker', args, { timeout: 120_000 });

  const run = async (script: string, arg: string, env: Record<string, string> = {}) => {
    const r = await driver.exec(handle, {
      cmd: 'node',
      args: ['-e', script, arg],
      env,
      timeoutMs: 30_000,
    });
    return r.stdout.trim();
  };

  beforeAll(async () => {
    const dists = [
      'apps/runner-egress-proxy/dist/main.js',
      'packages/sandbox-driver/dist/egress.js',
      'packages/net/dist/index.js',
    ];
    if (!dists.every((d) => existsSync(path.join(REPO, d)))) {
      await exec('pnpm', ['--filter', '@mergecrew/runner-egress-proxy...', 'build'], {
        cwd: REPO,
        timeout: 300_000,
      });
    }
    await docker('network', 'create', '--internal', sandboxNet);
    await docker('network', 'create', egressNet);
    // A private service the proxy can reach by name: the SSRF target.
    await docker(
      'run',
      '-d',
      '--rm',
      '--name',
      targetName,
      '--network',
      egressNet,
      '--network-alias',
      'internal-target',
      IMAGE,
      'node',
      '-e',
      "require('http').createServer((q,s)=>s.end('internal')).listen(80)",
    );
    // The proxy from the built dist: proxy, the egress part of
    // sandbox-driver and @mergecrew/net. No third-party packages.
    await docker(
      'run',
      '-d',
      '--rm',
      '--name',
      proxyName,
      '--network',
      egressNet,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      '10006:10006',
      '-e',
      `RUNNER_EGRESS_PROXY_SECRET=${secret}`,
      '-v',
      `${path.join(REPO, 'apps/runner-egress-proxy/dist')}:/app/dist:ro`,
      '-v',
      `${path.join(REPO, 'packages/sandbox-driver/package.json')}:/app/node_modules/@mergecrew/sandbox-driver/package.json:ro`,
      '-v',
      `${path.join(REPO, 'packages/sandbox-driver/dist')}:/app/node_modules/@mergecrew/sandbox-driver/dist:ro`,
      '-v',
      `${path.join(REPO, 'packages/net/package.json')}:/app/node_modules/@mergecrew/net/package.json:ro`,
      '-v',
      `${path.join(REPO, 'packages/net/dist')}:/app/node_modules/@mergecrew/net/dist:ro`,
      '-w',
      '/app',
      IMAGE,
      'node',
      'dist/main.js',
    );
    await docker('network', 'connect', '--alias', 'runner-egress-proxy', sandboxNet, proxyName);

    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-egress-e2e-'));
    driver = new DockerDriver({
      defaultImage: IMAGE,
      egressProxy: { network: sandboxNet, proxyUrl: 'http://runner-egress-proxy:3128', secret },
    });
    handle = await driver.start({
      runId: 'e2e-egress',
      stepId: 'e2e-step',
      projectId: 'e2e-proj',
      organizationId: 'e2e-org',
      workspacePath: workspace,
      // The SSRF target is allowlisted on purpose: the address check,
      // not the host list, has to stop it.
      egressAllowlist: ['internal-target', '169.254.169.254'],
      egressDefaultHosts: ['registry.npmjs.org'],
      resources: { cpu: 1, memoryMb: 512, pids: 256, timeoutMs: 60_000 },
    });
  }, 300_000);

  afterAll(async () => {
    if (handle) await driver.stop(handle).catch(() => {});
    await docker('rm', '-f', proxyName, targetName).catch(() => {});
    await docker('network', 'rm', sandboxNet).catch(() => {});
    await docker('network', 'rm', egressNet).catch(() => {});
    if (workspace) await fs.rm(workspace, { recursive: true, force: true });
  }, 120_000);

  it(
    'npm reaches the registry through the proxy',
    async () => {
      const r = await driver.exec(handle, {
        cmd: 'npm',
        args: ['view', 'left-pad', 'version'],
        env: { HOME: '/home/mergecrew', npm_config_update_notifier: 'false' },
        timeoutMs: 60_000,
      });
      expect(r.stderr).not.toMatch(/ECONNREFUSED|EAI_AGAIN|ENOTFOUND/);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
      const { stdout } = await docker('logs', proxyName);
      const allowed = stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .find((l) => l.event === 'egress.allowed' && l.host === 'registry.npmjs.org');
      expect(allowed).toMatchObject({
        port: 443,
        runId: 'e2e-egress',
        stepId: 'e2e-step',
        projectId: 'e2e-proj',
      });
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'a host outside the list is refused (403)',
    async () => {
      expect(await run(CONNECT_PROBE, 'example.com:443')).toMatch(/^HTTP\/1\.1 403 /);
      const r = await driver.exec(handle, {
        cmd: 'npm',
        args: ['view', 'left-pad', 'version', '--registry=https://registry.yarnpkg.com/'],
        env: {
          HOME: '/home/mergecrew',
          npm_config_update_notifier: 'false',
          npm_config_fetch_retries: '0',
        },
        timeoutMs: 60_000,
      });
      expect(r.exitCode).not.toBe(0);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'the proxy wants the credential (407 without it)',
    async () => {
      expect(await run(CONNECT_PROBE, 'registry.npmjs.org:443', { NOAUTH: '1' })).toMatch(
        /^HTTP\/1\.1 407 /,
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'nothing is reachable directly: no route, no DNS',
    async () => {
      expect(await run(DIRECT_PROBE, '1.1.1.1:443')).not.toBe('CONNECTED');
      expect(await run(DIRECT_PROBE, '93.184.215.14:80')).not.toBe('CONNECTED');
      expect(await run(DNS_PROBE, 'registry.npmjs.org')).toMatch(/^ERR /);
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    'private and metadata addresses are refused through the proxy, even when allowlisted',
    async () => {
      expect(await run(CONNECT_PROBE, 'internal-target:80')).toMatch(/^HTTP\/1\.1 403 /);
      expect(await run(CONNECT_PROBE, '169.254.169.254:80')).toMatch(/^HTTP\/1\.1 403 /);
      const { stdout } = await docker('logs', proxyName);
      const reasons = stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.event === 'egress.denied')
        .map((l) => `${l.host}:${l.reason}`);
      expect(reasons).toEqual(
        expect.arrayContaining(['internal-target:private', '169.254.169.254:metadata']),
      );
    },
    SCENARIO_TIMEOUT_MS,
  );
});
