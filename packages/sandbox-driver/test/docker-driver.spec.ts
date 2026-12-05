import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Hoisted mock of execa. Each test pushes onto `calls` to assert what
// commands the driver constructed and `responses` to script results.
const execaCalls: { cmd: string; args: string[] }[] = [];
type Response = { exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean; signal?: string | null };
const execaResponses: Response[] = [];
vi.mock('execa', () => ({
  execa: vi.fn(async (cmd: string, args: string[]) => {
    execaCalls.push({ cmd, args });
    const r = execaResponses.shift() ?? { exitCode: 0, stdout: '', stderr: '' };
    return {
      exitCode: r.exitCode,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
      timedOut: r.timedOut ?? false,
      signal: r.signal ?? null,
      failed: r.exitCode !== 0,
    };
  }),
}));

import {
  DockerDriver,
  CONTAINER_WORKSPACE,
  dockerSandboxIds,
  effectiveTimeoutMs,
  isNoSuchContainer,
} from '../src/docker-driver.js';
import { parseImagePrefixes } from '../src/sandbox-limits.js';
import { verifyEgressCredential } from '../src/egress.js';
import { inspect2010, inspectCurrent, ZERO_TIME, type FixtureContainer } from './fixtures/docker-inspect.js';

describe('DockerDriver', () => {
  let workspace: string;
  let workRoot: string;
  let stateDir: string;
  let driver: DockerDriver;
  const prevWorkRoot = process.env.RUNNER_WORKSPACE_ROOT;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'docker-driver-test-'));
    // The driver records sandbox names under <RUNNER_WORKSPACE_ROOT>/.sandboxes.
    workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'docker-driver-root-'));
    process.env.RUNNER_WORKSPACE_ROOT = workRoot;
    stateDir = path.join(workRoot, '.sandboxes');
    driver = new DockerDriver();
    execaCalls.length = 0;
    execaResponses.length = 0;
  });

  afterEach(async () => {
    if (prevWorkRoot === undefined) delete process.env.RUNNER_WORKSPACE_ROOT;
    else process.env.RUNNER_WORKSPACE_ROOT = prevWorkRoot;
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(workRoot, { recursive: true, force: true });
  });

  const recorded = async () => (await fs.readdir(stateDir).catch(() => [])).sort();

  it('start() creates the container with the hardening flags + workspace mount, then starts it by name', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'abc123\n' });
    const handle = await driver.start({
      runId: 'run-1',
      projectId: 'proj-1',
      organizationId: 'org-1',
      workspacePath: workspace,
      image: 'ghcr.io/mergecrew/runner-node:20',
      resources: { cpu: 2, memoryMb: 1024, pids: 256, timeoutMs: 60_000 },
    });
    // Sandboxes are addressed by name, never by container id (Docker API
    // proxy): `docker create --name` then `docker start <name>`, never
    // `docker run` (which starts the container by id).
    expect(handle.id).toMatch(/^mergecrew-run-1-[0-9a-f]{8}$/);
    expect(execaCalls[0]!.args.slice(0, 4)).toEqual(['create', '--name', handle.id, '--rm']);
    expect(execaCalls[1]!.args).toEqual(['start', handle.id]);
    expect(execaCalls).toHaveLength(2);
    expect(handle.driver).toBe('docker');
    expect(handle.workspacePath).toBe(CONTAINER_WORKSPACE);

    const args = execaCalls[0]!.args;
    expect(args).toContain('--user');
    const ids = dockerSandboxIds();
    expect(args).toContain(`${ids.uid}:${ids.gid}`);
    expect(args).toContain('--read-only');
    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).toContain('--cap-drop');
    expect(args).toContain('--security-opt');
    expect(args).toContain('no-new-privileges');
    expect(args).toContain('--cpus');
    expect(args[args.indexOf('--cpus') + 1]).toBe('2');
    expect(args).toContain('--memory');
    expect(args[args.indexOf('--memory') + 1]).toBe('1024m');
    expect(args).toContain('--pids-limit');
    expect(args[args.indexOf('--pids-limit') + 1]).toBe('256');
    expect(args).toContain('--ulimit');
    // Workspace volume mount.
    expect(args).toContain('--volume');
    expect(args[args.indexOf('--volume') + 1]).toBe(`${workspace}:${CONTAINER_WORKSPACE}:rw`);
    // Labels carry the tenant identifiers for telemetry / cleanup sweeps.
    expect(args).toContain('--label');
    expect(args).toContain('mergecrew.runId=run-1');
    expect(args).toContain('mergecrew.projectId=proj-1');
    expect(args).toContain('mergecrew.organizationId=org-1');
    // Image + entrypoint to keep it alive.
    expect(args).toContain('ghcr.io/mergecrew/runner-node:20');
    // Keep-alive bounded by the lifetime (default 6h).
    expect(args.slice(-2)).toEqual(['sleep', String(6 * 60 * 60)]);
  });

  it('start() uses the default image when none supplied', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
    await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    const args = execaCalls[0]!.args;
    expect(args).toContain('node:26-bookworm-slim');
  });

  it('joins the configured egress network when egressAllowlist is set', async () => {
    const d = new DockerDriver({ egressNetwork: 'mergecrew-egress' });
    execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
    await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
      egressAllowlist: ['api.github.com'],
    });
    const args = execaCalls[0]!.args;
    expect(args[args.indexOf('--network') + 1]).toBe('mergecrew-egress');
  });

  it('stays on --network none when egressAllowlist is set but no egress network configured', async () => {
    const d = new DockerDriver(); // egressNetwork not set
    execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
    await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
      egressAllowlist: ['api.github.com'],
    });
    const args = execaCalls[0]!.args;
    expect(args[args.indexOf('--network') + 1]).toBe('none');
  });

  it('stays on --network none when egress network is configured but allowlist is empty', async () => {
    const d = new DockerDriver({ egressNetwork: 'mergecrew-egress' });
    execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
    await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
      egressAllowlist: [],
    });
    const args = execaCalls[0]!.args;
    expect(args[args.indexOf('--network') + 1]).toBe('none');
  });

  describe('egress proxy', () => {
    const SECRET = 'x'.repeat(48);
    const proxy = {
      network: 'mergecrew-sandbox',
      proxyUrl: 'http://runner-egress-proxy:3128',
      secret: SECRET,
    };
    const base = () => ({
      runId: 'r',
      stepId: 's',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    const networkOf = (args: string[]) => args[args.indexOf('--network') + 1];
    const execEnv = (args: string[]) => {
      const env: Record<string, string> = {};
      for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === '-e') {
          const [k, ...v] = args[i + 1]!.split('=');
          env[k!] = v.join('=');
        }
      }
      return env;
    };
    const credentialOf = (env: Record<string, string>) =>
      verifyEgressCredential(new URL(env.HTTPS_PROXY!).password, SECRET);

    it('joins the sandbox network with the stack registries when the project sets no allowlist', async () => {
      const d = new DockerDriver({ egressProxy: proxy, egressNetwork: 'legacy-egress' });
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      const handle = await d.start({ ...base(), egressDefaultHosts: ['registry.npmjs.org'] });
      const create = execaCalls[0]!.args;
      expect(networkOf(create)).toBe('mergecrew-sandbox');
      expect(create).not.toContain('--dns');
      // No proxy settings baked into the container: they come per command.
      expect(create.join(' ')).not.toMatch(/PROXY|egress/i);

      execaCalls.length = 0;
      execaResponses.push({ exitCode: 0, stdout: '' });
      await d.exec(handle, {
        cmd: 'npm',
        args: ['ci'],
        env: { HTTPS_PROXY: 'http://elsewhere:1' },
      });
      const env = execEnv(execaCalls[0]!.args);
      expect(env.HTTPS_PROXY).toMatch(/^http:\/\/mergecrew:v1\.[^@]+@runner-egress-proxy:3128$/);
      expect(env.npm_config_https_proxy).toBe(env.HTTPS_PROXY);
      expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
      const check = credentialOf(env);
      expect(check).toMatchObject({
        ok: true,
        claims: {
          hosts: ['registry.npmjs.org'],
          runId: 'r',
          stepId: 's',
          projectId: 'p',
          organizationId: 'o',
        },
      });
    });

    it('adds the project allowlist to the registries, normalised and de-duplicated', async () => {
      const d = new DockerDriver({ egressProxy: proxy });
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      const handle = await d.start({
        ...base(),
        egressAllowlist: ['API.github.com', 'registry.npmjs.org'],
        egressDefaultHosts: ['registry.npmjs.org'],
        resources: { timeoutMs: 60_000 },
      });
      execaCalls.length = 0;
      execaResponses.push({ exitCode: 0, stdout: '' });
      const before = Date.now();
      await d.exec(handle, { cmd: 'true', args: [] });
      const check = credentialOf(execEnv(execaCalls[0]!.args));
      if (!check.ok) throw new Error(check.reason);
      expect(check.claims.hosts).toEqual(['api.github.com', 'registry.npmjs.org']);
      // Expires a few minutes after the command's timeout, not hours later.
      expect(check.claims.exp * 1000).toBeGreaterThan(before + 60_000);
      expect(check.claims.exp * 1000).toBeLessThan(before + 60_000 + 6 * 60_000);
    });

    it('stays on --network none, with no proxy env, when there are no hosts (opt-out)', async () => {
      const d = new DockerDriver({ egressProxy: proxy });
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      const handle = await d.start({ ...base(), egressAllowlist: [], egressDefaultHosts: [] });
      expect(networkOf(execaCalls[0]!.args)).toBe('none');
      execaCalls.length = 0;
      execaResponses.push({ exitCode: 0, stdout: '' });
      await d.exec(handle, { cmd: 'true', args: [] });
      expect(execaCalls[0]!.args.filter((a) => /proxy/i.test(a))).toEqual([]);
    });

    it('without a proxy: registries alone give no network and no warning', async () => {
      const warn = vi.fn();
      const d = new DockerDriver({ logger: { info: vi.fn(), warn, error: vi.fn() } });
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      const handle = await d.start({ ...base(), egressDefaultHosts: ['registry.npmjs.org'] });
      expect(networkOf(execaCalls[0]!.args)).toBe('none');
      expect(warn).not.toHaveBeenCalled();
      execaCalls.length = 0;
      execaResponses.push({ exitCode: 0, stdout: '' });
      await d.exec(handle, { cmd: 'true', args: [] });
      expect(execaCalls[0]!.args.filter((a) => /proxy/i.test(a))).toEqual([]);
    });

    it('without a proxy: an explicit allowlist logs one warning per start and stays offline', async () => {
      const warn = vi.fn();
      const d = new DockerDriver({ logger: { info: vi.fn(), warn, error: vi.fn() } });
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      await d.start({ ...base(), egressAllowlist: ['api.github.com'] });
      expect(networkOf(execaCalls[0]!.args)).toBe('none');
      const calls = warn.mock.calls.filter(([f]) => f.event === 'sandbox.egress_unavailable');
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toMatchObject({ runId: 'r', stepId: 's', projectId: 'p', hosts: 1 });
    });

    it('the deprecated egress network ignores the registry defaults', async () => {
      const d = new DockerDriver({ egressNetwork: 'mergecrew-egress', dnsResolver: '172.30.0.53' });
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      await d.start({ ...base(), egressDefaultHosts: ['registry.npmjs.org'] });
      expect(networkOf(execaCalls[0]!.args)).toBe('none');
      execaCalls.length = 0;
      execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
      await d.start({ ...base(), egressAllowlist: ['api.github.com'] });
      const args = execaCalls[0]!.args;
      expect(networkOf(args)).toBe('mergecrew-egress');
      expect(args[args.indexOf('--dns') + 1]).toBe('172.30.0.53');
    });
  });

  it('start() passes --runtime when ociRuntime is configured', async () => {
    const d = new DockerDriver({ ociRuntime: 'runsc' });
    execaResponses.push({ exitCode: 0, stdout: 'abc\n' });
    await d.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace });
    const args = execaCalls[0]!.args;
    expect(args).toContain('--runtime');
    expect(args[args.indexOf('--runtime') + 1]).toBe('runsc');
  });

  it('start() throws when docker create fails, and removes what it may have left', async () => {
    execaResponses.push({ exitCode: 125, stderr: 'pull access denied' });
    await expect(
      driver.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace }),
    ).rejects.toThrow(/docker create failed/);
    expect(execaCalls.map((c) => c.args[0])).toEqual(['create', 'rm']);
    expect(await recorded()).toEqual([]);
  });

  it('start() removes the container when docker start fails', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    execaResponses.push({ exitCode: 1, stderr: 'oci runtime error' });
    execaResponses.push({ exitCode: 0 });
    await expect(
      driver.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace }),
    ).rejects.toThrow(/docker start failed/);
    const name = execaCalls[0]!.args[2]!;
    expect(execaCalls.map((c) => c.args)).toEqual([
      expect.arrayContaining(['create']),
      ['start', name],
      ['rm', '-f', name],
    ]);
    expect(await recorded()).toEqual([]);
  });

  it('records each sandbox name for the orphan sweep until it is removed', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    expect(await recorded()).toEqual([handle.id]);
    // A failed removal keeps the record, so a later sweep retries.
    execaResponses.push({ exitCode: 1, stderr: 'Error response from daemon: conflict' });
    await driver.stop(handle);
    expect(await recorded()).toEqual([handle.id]);
    // Gone already counts as removed.
    execaResponses.push({
      exitCode: 1,
      stderr: `Error response from daemon: No such container: ${handle.id}`,
    });
    await driver.stop(handle);
    expect(await recorded()).toEqual([]);
  });

  it('start() throws when workspacePath does not exist', async () => {
    await expect(
      driver.start({
        runId: 'r',
        projectId: 'p',
        organizationId: 'o',
        workspacePath: path.join(workspace, 'missing'),
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it('exec() builds docker exec with the in-container working dir', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' }); // start
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: 'hello' });

    const r = await driver.exec(handle, { cmd: 'echo', args: ['hello'], cwd: 'sub' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hello');

    const args = execaCalls[0]!.args;
    expect(args[0]).toBe('exec');
    expect(args).toContain('--workdir');
    expect(args[args.indexOf('--workdir') + 1]).toBe(`${CONTAINER_WORKSPACE}/sub`);
    expect(args).toContain(handle.id);
    expect(args).toContain('echo');
    expect(args).toContain('hello');
  });

  it('exec() sets HOME to the writable sandbox home unless the caller sets it', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    const envOf = (args: string[]): string[] =>
      args.flatMap((a, i) => (a === '-e' && i + 1 < args.length ? [args[i + 1]!] : []));

    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: '' });
    await driver.exec(handle, { cmd: 'npm', args: ['ci'] });
    expect(envOf(execaCalls[0]!.args)).toContain('HOME=/home/mergecrew');

    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: '' });
    await driver.exec(handle, { cmd: 'npm', args: ['ci'], env: { HOME: '/tmp/h' } });
    const env = envOf(execaCalls[0]!.args);
    expect(env).toContain('HOME=/tmp/h');
    expect(env).not.toContain('HOME=/home/mergecrew');
  });

  it('exec() forwards env via -e KEY=VAL', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: '' });

    await driver.exec(handle, { cmd: 'true', args: [], env: { CI: '1', NODE_ENV: 'test' } });
    const args = execaCalls[0]!.args;
    const envFlags: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '-e') envFlags.push(args[i + 1]!);
    }
    expect(envFlags).toContain('CI=1');
    expect(envFlags).toContain('NODE_ENV=test');
  });

  it('kill() invokes docker kill', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: '' });
    await driver.kill(handle);
    expect(execaCalls[0]!).toEqual({ cmd: 'docker', args: ['kill', handle.id] });
  });

  it('stop() invokes docker rm -f and forgets the workspace mapping', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: '' });
    await driver.stop(handle);
    expect(execaCalls[0]!).toEqual({ cmd: 'docker', args: ['rm', '-f', handle.id] });

    // After stop(), the file-bridge map is cleared, so subsequent file ops
    // fail rather than silently reading from a stale path.
    await expect(driver.readFile(handle, 'x')).rejects.toThrow(/unknown sandbox handle/);
  });

  it('readFile / writeFile round-trip via the host bind mount', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    await driver.writeFile(handle, 'a/b.txt', 'payload');
    const buf = await driver.readFile(handle, 'a/b.txt');
    expect(buf.toString()).toBe('payload');
  });

  it('readFile rejects absolute paths and traversal', async () => {
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await driver.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    await expect(driver.readFile(handle, '/etc/passwd')).rejects.toThrow(/absolute paths/);
    await expect(driver.readFile(handle, '../escape')).rejects.toThrow(/escapes the sandbox/);
  });

  it('respects a custom docker bin (for podman compat)', async () => {
    const d = new DockerDriver({ dockerBin: 'podman' });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    await d.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace });
    expect(execaCalls[0]!.cmd).toBe('podman');
  });

  it('start() emits a sandbox.cold_start event with durationMs (#565)', async () => {
    const events: { msg: string; meta: any }[] = [];
    const d = new DockerDriver({
      logger: {
        info: (meta, msg) => events.push({ msg, meta }),
        warn: () => undefined,
        error: () => undefined,
      },
    });
    execaResponses.push({ exitCode: 0, stdout: 'cid-1\n' });
    await d.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace });
    const coldStart = events.find((e) => e.meta?.event === 'sandbox.cold_start');
    expect(coldStart, 'sandbox.cold_start event was emitted').toBeTruthy();
    expect(coldStart!.meta.driver).toBe('docker');
    expect(coldStart!.meta.runId).toBe('r');
    expect(coldStart!.meta.containerId).toBe('cid-1');
    expect(typeof coldStart!.meta.durationMs).toBe('number');
    expect(coldStart!.meta.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('exec() emits sandbox.oom_suspected with confirmed OOMKilled=true on exit 137 (#565)', async () => {
    const events: { level: 'warn' | 'info'; msg: string; meta: any }[] = [];
    const d = new DockerDriver({
      logger: {
        info: (meta, msg) => events.push({ level: 'info', msg, meta }),
        warn: (meta, msg) => events.push({ level: 'warn', msg, meta }),
        error: () => undefined,
      },
    });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' }); // start
    const handle = await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    // exec returns 137 (SIGKILL); inspect reports OOMKilled=true.
    execaResponses.push({ exitCode: 137, stdout: '', stderr: '' });
    execaResponses.push({ exitCode: 0, stdout: 'true\n' });
    const r = await d.exec(handle, { cmd: 'memhog', args: [] });
    expect(r.exitCode).toBe(137);
    const oom = events.find((e) => e.meta?.event === 'sandbox.oom_suspected');
    expect(oom, 'sandbox.oom_suspected event was emitted').toBeTruthy();
    expect(oom!.level).toBe('warn');
    expect(oom!.meta.containerOomKilled).toBe(true);
    expect(oom!.meta.exitCode).toBe(137);
    expect(oom!.meta.cmd).toBe('memhog');
  });

  it('exec() emits sandbox.oom_suspected with containerOomKilled=false when only the exec process was killed', async () => {
    const events: { meta: any }[] = [];
    const d = new DockerDriver({
      logger: {
        info: () => undefined,
        warn: (meta) => events.push({ meta }),
        error: () => undefined,
      },
    });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaResponses.push({ exitCode: 137, stdout: '', stderr: '' });
    execaResponses.push({ exitCode: 0, stdout: 'false\n' });
    await d.exec(handle, { cmd: 'memhog', args: [] });
    const oom = events.find((e) => e.meta?.event === 'sandbox.oom_suspected');
    expect(oom).toBeTruthy();
    expect(oom!.meta.containerOomKilled).toBe(false);
  });

  it('exec() does NOT emit sandbox.oom_suspected on a plain non-137 failure', async () => {
    const events: { meta: any }[] = [];
    const d = new DockerDriver({
      logger: {
        info: () => undefined,
        warn: (meta) => events.push({ meta }),
        error: () => undefined,
      },
    });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const handle = await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaResponses.push({ exitCode: 1, stdout: '', stderr: 'normal failure' });
    await d.exec(handle, { cmd: 'false', args: [] });
    expect(events.find((e) => e.meta?.event === 'sandbox.oom_suspected')).toBeUndefined();
  });

  it('start() refuses an image reference that looks like a flag', async () => {
    await expect(
      driver.start({
        runId: 'r',
        projectId: 'p',
        organizationId: 'o',
        workspacePath: workspace,
        image: '--privileged',
      }),
    ).rejects.toThrow(/invalid image reference/);
    expect(execaCalls).toHaveLength(0);
  });

  it('start() refuses cache mounts outside the sandbox roots', async () => {
    const d = new DockerDriver({ allowedMountRoots: ['/var/mergecrew/cache'] });
    await expect(
      d.start({
        runId: 'r',
        projectId: 'p',
        organizationId: 'o',
        workspacePath: workspace,
        cacheMounts: [{ hostPath: '/', containerPath: '/host' }],
      }),
    ).rejects.toThrow(/outside the sandbox roots/);
    await expect(
      d.start({
        runId: 'r',
        projectId: 'p',
        organizationId: 'o',
        workspacePath: workspace,
        cacheMounts: [{ hostPath: '/var/mergecrew/cache/../../etc', containerPath: '/c' }],
      }),
    ).rejects.toThrow(/normalised/);
    expect(execaCalls).toHaveLength(0);
  });

  it('start() allows cache mounts under the cache root', async () => {
    const d = new DockerDriver({ allowedMountRoots: ['/var/mergecrew/cache'] });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
      cacheMounts: [
        { hostPath: '/var/mergecrew/cache/o/p/npm', containerPath: '/home/mergecrew/.npm' },
      ],
    });
    expect(execaCalls[0]!.args).toContain('/var/mergecrew/cache/o/p/npm:/home/mergecrew/.npm:rw');
  });

  it('runs the docker CLI with daemon settings only, never the supervisor env', async () => {
    const { execa } = await import('execa');
    const prev = { ...process.env };
    process.env.DOCKER_HOST = 'tcp://docker-proxy:2375';
    process.env.KMS_MASTER_KEY = 'base64:secret';
    try {
      const d = new DockerDriver();
      execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
      await d.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace });
      const opts = (execa as any).mock.calls.at(-1)[2];
      expect(opts.extendEnv).toBe(false);
      expect(opts.env.DOCKER_HOST).toBe('tcp://docker-proxy:2375');
      expect(opts.env.KMS_MASTER_KEY).toBeUndefined();
    } finally {
      process.env = prev;
    }
  });

  it('start() clamps resources to the operator ceilings and fills unset pids / timeout', async () => {
    const events: any[] = [];
    const d = new DockerDriver({
      limits: { maxCpu: 2, maxMemoryMb: 2048, maxPids: 512, maxTimeoutMs: 60_000 },
      logger: { info: () => {}, warn: (fields) => events.push(fields), error: () => {} },
    });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
      resources: { cpu: 64, memoryMb: 512 * 1024, pids: 1_000_000, timeoutMs: 24 * 3600_000 },
    });
    const args = execaCalls[0]!.args;
    expect(args[args.indexOf('--cpus') + 1]).toBe('2');
    expect(args[args.indexOf('--memory') + 1]).toBe('2048m');
    expect(args[args.indexOf('--pids-limit') + 1]).toBe('512');
    expect(events.find((e) => e?.event === 'sandbox.resources_clamped')?.clamped).toHaveLength(4);

    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    await d.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace });
    expect(execaCalls[0]!.args[execaCalls[0]!.args.indexOf('--pids-limit') + 1]).toBe('512');
  });

  it('exec() applies the sandbox-wide timeout unless the caller asks for less', async () => {
    const { execa } = await import('execa');
    const d = new DockerDriver({ limits: { maxTimeoutMs: 60_000 } });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const h = await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
      resources: { timeoutMs: 120_000 },
    });
    await d.exec(h, { cmd: 'true', args: [] });
    expect((execa as any).mock.calls.at(-1)[2].timeout).toBe(60_000);
    await d.exec(h, { cmd: 'true', args: [], timeoutMs: 5_000 });
    expect((execa as any).mock.calls.at(-1)[2].timeout).toBe(5_000);
    expect(effectiveTimeoutMs(undefined, undefined)).toBe(0);
    expect(effectiveTimeoutMs(0, 10)).toBe(10);
  });

  it('start() refuses project images from registries outside the allowlist, before any Docker call', async () => {
    const d = new DockerDriver({
      defaultImage: 'registry.internal/base:1',
      allowedImagePrefixes: parseImagePrefixes('docker.io/library/,ghcr.io/mergecrew/'),
    });
    const digest = '@sha256:' + 'c'.repeat(64);
    for (const image of [
      'localhost:5000/x',
      '10.0.0.5/x:1',
      'evil.example.com/a/b',
      'someuser/app',
      'ghcr.io/mergecrew-x/y',
      // A tag or digest never changes which repository is pulled.
      'evil.example.com/a/b' + digest,
      'evil.example.com/library/node:22',
      'someuser/node:docker.io',
      'evil.example.com/ghcr.io/mergecrew/x:1' + digest,
      // Only the operator's default image itself is exempt.
      'registry.internal/base:2',
      'registry.internal/base:1' + digest,
    ]) {
      await expect(
        d.start({
          runId: 'r',
          projectId: 'p',
          organizationId: 'o',
          workspacePath: workspace,
          image,
        }),
      ).rejects.toThrow(/not from an allowed registry/);
    }
    expect(execaCalls).toHaveLength(0);
    for (const image of [
      'node:22',
      'python:3.13-slim',
      'node:22' + digest,
      'ghcr.io/mergecrew/runner-node:22' + digest,
      'registry.internal/base:1',
    ]) {
      execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
      await d.start({
        runId: 'r',
        projectId: 'p',
        organizationId: 'o',
        workspacePath: workspace,
        image,
      });
    }
    // No `image` → the operator default, always allowed.
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    await d.start({ runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: workspace });
  });

  it('stops the sandbox when the workspace outgrows its disk limit', async () => {
    const d = new DockerDriver({ disk: { maxWorkspaceBytes: 64 * 1024 } });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const h = await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    await fs.writeFile(path.join(workspace, 'big.bin'), Buffer.alloc(512 * 1024, 1));
    execaCalls.length = 0;
    execaResponses.push({ exitCode: 0, stdout: 'ok' });
    const r = await d.exec(h, { cmd: 'make', args: [] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/workspace grew to .* over the 64 KiB limit/);
    expect(execaCalls.map((c) => c.args[0])).toEqual(['exec', 'kill']);
    expect(execaCalls[1]!.args).toEqual(['kill', h.id]);
    // Later commands fail fast with the same reason.
    execaCalls.length = 0;
    const again = await d.exec(h, { cmd: 'true', args: [] });
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toMatch(/workspace grew/);
    expect(execaCalls).toHaveLength(0);
  });

  it('stops the sandbox when free space on the workspace volume runs low', async () => {
    const d = new DockerDriver({ disk: { minFreeBytes: Number.MAX_SAFE_INTEGER } });
    execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
    const h = await d.start({
      runId: 'r',
      projectId: 'p',
      organizationId: 'o',
      workspacePath: workspace,
    });
    execaResponses.push({ exitCode: 0, stdout: '' });
    const r = await d.exec(h, { cmd: 'dd', args: [] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/free disk space on the workspace volume fell below/);
  });

  // ---------------------------------------------------------------
  // Orphan sweeper (#831). Verifies the supervisor-startup cleanup
  // pass that removes mergecrew-* containers left behind by a
  // previous crashed runner, against both old (20.10) and current
  // Docker CLI output.
  // ---------------------------------------------------------------
  describe('purgeOrphans', () => {
    const NOW = Date.parse('2026-06-01T12:00:00Z');
    const now = () => NOW;
    const LABELS = { 'mergecrew.runId': 'run-1', 'mergecrew.projectId': 'p', 'mergecrew.organizationId': 'o' };
    const hex = (n: number) => n.toString(16).padStart(64, 'a');

    const mixed = (): FixtureContainer[] => [
      // exited 2h ago → removed
      { id: hex(1), name: 'mergecrew-run-1-aaaa1111', status: 'exited', created: '2026-06-01T09:00:00Z', finishedAt: '2026-06-01T10:00:00Z', labels: LABELS },
      // exited 30 min ago → recent, kept
      { id: hex(2), name: 'mergecrew-run-2-bbbb2222', status: 'exited', created: '2026-06-01T11:00:00Z', finishedAt: '2026-06-01T11:30:00Z', labels: LABELS },
      // dead, FinishedAt unset → falls back to Created (5h ago) → removed
      { id: hex(3), name: 'mergecrew-run-3-cccc3333', status: 'dead', created: '2026-06-01T07:00:00Z', finishedAt: ZERO_TIME, labels: LABELS },
      // running (raced in after `ps`) → never touched
      { id: hex(4), name: 'mergecrew-run-4-dddd4444', status: 'running', created: '2026-06-01T07:00:00Z', finishedAt: ZERO_TIME, labels: LABELS },
      // our label but foreign name → not ours, kept
      { id: hex(5), name: 'someone-else', status: 'exited', created: '2026-06-01T07:00:00Z', finishedAt: '2026-06-01T07:10:00Z', labels: LABELS },
      // our name but no label → not ours, kept
      { id: hex(6), name: 'mergecrew-lookalike', status: 'exited', created: '2026-06-01T07:00:00Z', finishedAt: '2026-06-01T07:10:00Z', labels: null },
      // never started, created 3h ago → removed
      { id: hex(7), name: 'mergecrew-run-7-eeee7777', status: 'created', created: '2026-06-01T09:00:00Z', finishedAt: ZERO_TIME, labels: LABELS },
      // never started, created 5 min ago (a concurrent `docker run`) → kept
      { id: hex(8), name: 'mergecrew-run-8-ffff8888', status: 'created', created: '2026-06-01T11:55:00Z', finishedAt: ZERO_TIME, labels: LABELS },
    ];

    /** Record `names` as the driver does when it creates sandboxes. */
    async function remember(names: string[]) {
      await fs.mkdir(stateDir, { recursive: true });
      for (const n of names) await fs.writeFile(path.join(stateDir, n), '');
    }

    async function scriptSweep(inspectStdout: string, names: string[], rmExitCodes: number[] = []) {
      await remember(names);
      execaResponses.push({ exitCode: 0, stdout: inspectStdout });
      for (const code of rmExitCodes) {
        execaResponses.push({ exitCode: code, stdout: '', stderr: code ? 'Error: No such container' : '' });
      }
    }

    for (const [label, render, withNanos] of [
      ['Docker CLI 20.10', inspect2010, false],
      ['current Docker CLI', inspectCurrent, true],
    ] as const) {
      it(`removes only finished sandbox containers past the grace period (${label})`, async () => {
        const containers = mixed().map((c) =>
          withNanos
            ? {
                ...c,
                created: c.created.replace('Z', '.123456789Z'),
                finishedAt: c.finishedAt === ZERO_TIME ? c.finishedAt : c.finishedAt.replace('Z', '.987654321Z'),
              }
            : c,
        );
        await scriptSweep(
          render(containers),
          containers.map((c) => c.name),
          [0, 0, 0],
        );

        const result = await driver.purgeOrphans({ now });

        // The 5h-old running one is within the running-age bound (lifetime + 15m): recent.
        expect(result).toEqual({ candidates: 3, removed: 3, skippedRecent: 3 });
        // Never lists containers; inspects recorded names only, and names
        // that aren't sandbox names are never inspected.
        expect(execaCalls.some((c) => c.args[0] === 'ps')).toBe(false);
        const inspect = execaCalls.find((c) => c.args[0] === 'inspect')!;
        expect(inspect.args).not.toContain('someone-else');
        expect(inspect.args).not.toContain('mergecrew-lookalike');
        const rmCalls = execaCalls.filter((c) => c.args[0] === 'rm');
        // Plain `docker rm <name>` — no -f, so a container restarted in the
        // meantime makes rm fail instead of being killed.
        expect(rmCalls.map((c) => c.args)).toEqual([
          ['rm', 'mergecrew-run-1-aaaa1111'],
          ['rm', 'mergecrew-run-3-cccc3333'],
          ['rm', 'mergecrew-run-7-eeee7777'],
        ]);
        // Removed ones are forgotten; the rest stay recorded.
        const left = await recorded();
        expect(left).not.toContain('mergecrew-run-1-aaaa1111');
        expect(left).toContain('mergecrew-run-2-bbbb2222');
      });
    }

    it('never asks Docker for the container list', async () => {
      await remember(['mergecrew-run-1-aaaa1111']);
      execaResponses.push({ exitCode: 0, stdout: '[]' });
      await driver.purgeOrphans({ now });
      expect(execaCalls.map((c) => c.args[0])).toEqual(['inspect']);
    });

    it('drops records of containers that no longer exist', async () => {
      const gone = 'mergecrew-run-9-99999999';
      const kept = 'mergecrew-run-8-88888888';
      await remember([gone, kept]);
      // `kept` can't be read for another reason (e.g. refused): keep its record.
      execaResponses.push({
        exitCode: 1,
        stdout: '[]',
        stderr: `Error: No such container: ${gone}\nError response from daemon: forbidden ${kept}`,
      });
      const result = await driver.purgeOrphans({ now });
      expect(result).toEqual({ candidates: 0, removed: 0, skippedRecent: 0 });
      expect(await recorded()).toEqual([kept]);
    });

    it('inspects candidates by name, as containers, in batches', async () => {
      const ids = Array.from({ length: 120 }, (_, i) => `mergecrew-run-${i}-${hex(i).slice(0, 8)}`);
      await remember(ids);
      execaResponses.push({ exitCode: 0, stdout: '[]' });
      execaResponses.push({ exitCode: 0, stdout: '[]' });
      execaResponses.push({ exitCode: 0, stdout: '[]' });

      await driver.purgeOrphans({ now });

      const inspects = execaCalls.filter((c) => c.args[0] === 'inspect');
      expect(inspects.map((c) => c.args.length - 3)).toEqual([50, 50, 20]);
      expect(inspects[0]!.args.slice(0, 3)).toEqual(['inspect', '--type', 'container']);
    });

    it('uses partial inspect output when a recorded container is gone', async () => {
      const gone = 'mergecrew-run-99-0000aaaa';
      const c: FixtureContainer = {
        id: hex(1), name: 'mergecrew-run-1-aaaa1111', status: 'exited',
        created: '2026-06-01T09:00:00Z', finishedAt: '2026-06-01T10:00:00Z', labels: LABELS,
      };
      await remember(['mergecrew-run-1-aaaa1111', gone]);
      execaResponses.push({ exitCode: 1, stdout: inspect2010([c]), stderr: `Error: No such container: ${gone}` });
      execaResponses.push({ exitCode: 0, stdout: '' });

      const result = await driver.purgeOrphans({ now });

      expect(result).toEqual({ candidates: 1, removed: 1, skippedRecent: 0 });
      expect(await recorded()).toEqual([]);
    });

    it('caps at maxRemovals when there are many orphans', async () => {
      const containers: FixtureContainer[] = Array.from({ length: 5 }, (_, i) => ({
        id: hex(i + 1), name: `mergecrew-run-${i}-aaaaaaaa`, status: 'exited',
        created: '2026-06-01T06:00:00Z', finishedAt: '2026-06-01T07:00:00Z', labels: LABELS,
      }));
      await scriptSweep(
        inspectCurrent(containers),
        containers.map((c) => c.name),
        [0, 0, 0],
      );

      const result = await driver.purgeOrphans({ now, maxRemovals: 3 });

      expect(result.candidates).toBe(5);
      expect(result.removed).toBe(3);
      expect(execaCalls.filter((c) => c.args[0] === 'rm')).toHaveLength(3);
    });

    it('continues on individual rm failure, warn-logs each', async () => {
      const warn = vi.fn();
      const d = new DockerDriver({ logger: { info: () => {}, warn, error: () => {} } });
      const containers: FixtureContainer[] = [
        { id: hex(1), name: 'mergecrew-run-a-aaaa1111', status: 'exited', created: '2026-06-01T06:00:00Z', finishedAt: '2026-06-01T07:00:00Z', labels: LABELS },
        { id: hex(2), name: 'mergecrew-run-b-bbbb2222', status: 'exited', created: '2026-06-01T06:00:00Z', finishedAt: '2026-06-01T07:00:00Z', labels: LABELS },
      ];
      await scriptSweep(
        inspect2010(containers),
        containers.map((c) => c.name),
        [1, 0],
      );

      const result = await d.purgeOrphans({ now });

      expect(result.candidates).toBe(2);
      expect(result.removed).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'mergecrew-run-a-aaaa1111' }),
        'orphan sweep: docker rm failed',
      );
    });

    it('keeps containers whose age cannot be read and warns', async () => {
      const warn = vi.fn();
      const d = new DockerDriver({ logger: { info: () => {}, warn, error: () => {} } });
      const c: FixtureContainer = {
        id: hex(1), name: 'mergecrew-run-1-aaaa1111', status: 'exited',
        created: 'garbage', finishedAt: ZERO_TIME, labels: LABELS,
      };
      await scriptSweep(inspect2010([c]), [c.name]);

      const result = await d.purgeOrphans({ now });

      expect(result).toEqual({ candidates: 0, removed: 0, skippedRecent: 0 });
      expect(execaCalls.filter((x) => x.args[0] === 'rm')).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'runner.orphan_sweep_unknown_age', count: 1 }),
        expect.stringContaining('could not be read'),
      );
    });

    it('force-removes sandboxes still running past the running-age bound', async () => {
      const containers: FixtureContainer[] = [
        {
          id: hex(1),
          name: 'mergecrew-run-1-aaaa1111',
          status: 'running',
          created: '2026-05-31T12:00:00Z',
          finishedAt: ZERO_TIME,
          labels: LABELS,
        },
        {
          id: hex(2),
          name: 'mergecrew-run-2-bbbb2222',
          status: 'running',
          created: '2026-06-01T11:00:00Z',
          finishedAt: ZERO_TIME,
          labels: LABELS,
        },
        {
          id: hex(3),
          name: 'mergecrew-api',
          status: 'running',
          created: '2026-05-01T00:00:00Z',
          finishedAt: ZERO_TIME,
          labels: {},
        },
      ];
      await scriptSweep(
        inspectCurrent(containers),
        containers.map((c) => c.name),
        [0],
      );
      const result = await driver.purgeOrphans({ now, maxRunningAgeMs: 6 * 60 * 60 * 1000 });
      expect(result).toEqual({ candidates: 1, removed: 1, skippedRecent: 1 });
      expect(execaCalls.filter((c) => c.args[0] === 'rm').map((c) => c.args)).toEqual([
        ['rm', '-f', 'mergecrew-run-1-aaaa1111'],
      ]);
      // Names without the sandbox prefix are never even inspected.
      expect(execaCalls.find((c) => c.args[0] === 'inspect')!.args).not.toContain('mergecrew-api');
    });

    it('no-ops when no sandbox is recorded', async () => {
      const result = await driver.purgeOrphans({ now });
      expect(result).toEqual({ candidates: 0, removed: 0, skippedRecent: 0 });
      expect(execaCalls).toHaveLength(0);
    });

    it('never treats the sandboxes this driver is using as candidates', async () => {
      execaResponses.push({ exitCode: 0, stdout: 'cid\n' });
      await driver.start({
        runId: 'r',
        projectId: 'p',
        organizationId: 'o',
        workspacePath: workspace,
      });
      execaCalls.length = 0;
      const result = await driver.purgeOrphans({ now });
      expect(result).toEqual({ candidates: 0, removed: 0, skippedRecent: 0 });
      expect(execaCalls).toHaveLength(0);
    });

    it('warns clearly when `docker inspect` output is not JSON', async () => {
      const warn = vi.fn();
      const d = new DockerDriver({ logger: { info: () => {}, warn, error: () => {} } });
      await remember(['mergecrew-run-1-aaaa1111']);
      execaResponses.push({ exitCode: 1, stdout: '', stderr: 'permission denied while trying to connect' });
      const result = await d.purgeOrphans({ now });
      expect(result).toEqual({ candidates: 0, removed: 0, skippedRecent: 0 });
      expect(execaCalls.filter((x) => x.args[0] === 'rm')).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'runner.orphan_sweep_failed', step: 'docker inspect' }),
        expect.stringMatching(/docker inspect failed/),
      );
      // A failed inspect never drops records.
      expect(await recorded()).toEqual(['mergecrew-run-1-aaaa1111']);
    });
  });

  it('isNoSuchContainer matches the daemon error for that name only', () => {
    const name = 'mergecrew-run-1-aaaa1111';
    expect(isNoSuchContainer(`Error: No such container: ${name}`, name)).toBe(true);
    expect(isNoSuchContainer(`Error: No such object: ${name}`, name)).toBe(true);
    expect(isNoSuchContainer('Error: No such container: mergecrew-run-2-bbbb2222', name)).toBe(
      false,
    );
    expect(isNoSuchContainer(`403 Forbidden ${name}`, name)).toBe(false);
    expect(isNoSuchContainer(undefined, name)).toBe(false);
  });
});
