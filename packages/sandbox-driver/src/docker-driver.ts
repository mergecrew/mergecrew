import { execa } from 'execa';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { promises as fs, lstatSync } from 'node:fs';

import type {
  ExecOpts,
  ExecResult,
  SandboxDriver,
  SandboxHandle,
  SandboxStartOpts,
  SandboxLogger,
} from './types.js';
import { classifySensitiveKey } from './env.js';
import { chownWorkspaceForSandbox } from './workspace-prep.js';
import { assertTextuallyInside, safeReadWorkspaceFile, safeWriteWorkspaceFile } from './safe-fs.js';
import {
  classifyOrphan,
  parseInspectOutput,
  SANDBOX_RUN_LABEL,
  type InspectedContainer,
} from './orphan-sweep.js';
import { assertSafeRunArgs, assertValidImageRef, SandboxPolicyError } from './run-args-policy.js';
import { clampResources, imageAllowed, type SandboxLimits } from './sandbox-limits.js';
import { SANDBOX_SETTINGS_DEFAULTS, sandboxCacheRootFromEnv } from './sandbox-settings.js';
import { egressProxyEnv, normalizeEgressHosts, signEgressCredential } from './egress.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** What a sandbox's proxy credentials carry (see egress.ts). */
interface SandboxEgressGrant {
  hosts: string[];
  runId: string;
  stepId?: string;
  projectId: string;
  organizationId: string;
}

/** A command's proxy credential outlives its timeout by this much. */
const EGRESS_CREDENTIAL_SLACK_MS = 5 * 60 * 1000;

/** Default bound on how long a sandbox container lives (its keep-alive process exits then). */
export const DEFAULT_SANDBOX_MAX_LIFETIME_MS = 6 * 60 * 60 * 1000;

/** Shape of the names `start()` gives sandboxes: `mergecrew-<runId>-<8 hex>`. */
const SANDBOX_NAME_SHAPE = /^mergecrew-[A-Za-z0-9][A-Za-z0-9_.-]*-[0-9a-f]{8}$/;

/** Container IDs per `docker inspect` call in the orphan sweep. */
const INSPECT_BATCH = 50;

export {
  CONTAINER_WORKSPACE,
  SANDBOX_UID,
  SANDBOX_GID,
  dockerSandboxIds,
} from './docker-driver-constants.js';
import { CONTAINER_WORKSPACE, dockerSandboxIds } from './docker-driver-constants.js';

export interface DockerDriverOpts {
  /** Image used when `SandboxStartOpts.image` is empty. */
  defaultImage?: string;
  /**
   * OCI runtime: `runc` (default), `runsc` (gVisor), `sysbox-runc`, etc.
   * Operators set this via RUNNER_OCI_RUNTIME without touching code.
   */
  ociRuntime?: string;
  /** Path to the docker (or podman) CLI. */
  dockerBin?: string;
  /**
   * Egress through the runner egress proxy (see egress.ts). A sandbox
   * whose step has egress hosts joins `network`, a Docker network
   * created with `internal: true` (no route off the host), and every
   * command it runs gets HTTP(S)_PROXY pointing at `proxyUrl` with a
   * short-lived credential, signed with `secret`, that lists those
   * hosts. From RUNNER_SANDBOX_NETWORK, RUNNER_EGRESS_PROXY_URL and
   * RUNNER_EGRESS_PROXY_SECRET. Takes precedence over `egressNetwork`.
   */
  egressProxy?: { network: string; proxyUrl: string; secret: string };
  /**
   * Deprecated (RUNNER_EGRESS_NETWORK): a network the sandbox joins when
   * the project has an egress allowlist, with whatever filtering the
   * host applies to it. Used only without `egressProxy`.
   */
  egressNetwork?: string;
  /**
   * Deprecated (RUNNER_DNS_RESOLVER): `--dns` for sandboxes on
   * `egressNetwork`. Unused with `egressProxy`.
   */
  dnsResolver?: string;
  /**
   * Host directories a sandbox bind mount may come from, in addition to
   * the step's own workspace. Defaults to RUNNER_WORKSPACE_ROOT and
   * RUNNER_CACHE_ROOT (or /var/mergecrew/cache) from the environment.
   */
  allowedMountRoots?: string[];
  /**
   * Operator ceilings applied to every sandbox, whatever the project's
   * `runner.resources` asks for (pids and per-command timeout are also
   * filled in when unset).
   */
  limits?: SandboxLimits;
  /**
   * Qualified registry / repository prefixes a project image may come
   * from (`docker.io/library/`, `ghcr.io/mergecrew/`), see
   * `parseImagePrefixes`. `null` or unset allows any image. The default
   * image is always allowed.
   */
  allowedImagePrefixes?: string[] | null;
  /**
   * How long a sandbox container may live, in ms. Its keep-alive process
   * exits after this, so a sandbox whose supervisor died still goes away.
   * Default 6h.
   */
  maxLifetimeMs?: number;
  /**
   * Disk guards for the bind-mounted workspace. When a command leaves
   * less than `minFreeBytes` free on the workspace filesystem (checked
   * while it runs), or the workspace grows past `maxWorkspaceBytes`
   * (checked after each command), the sandbox is stopped and every
   * later command fails with the reason. 0 / unset disables a guard.
   */
  disk?: { minFreeBytes?: number; maxWorkspaceBytes?: number; checkIntervalMs?: number };
  /**
   * Directory where the driver records the name of every sandbox it
   * creates (one empty file per sandbox, removed with the sandbox). The
   * orphan sweep reads it instead of listing containers, so the runner
   * never needs the Docker API's container list. Default:
   * `<RUNNER_WORKSPACE_ROOT>/.sandboxes`, which outlives the runner
   * container; sandboxes only ever mount their own run's workspace
   * below that root.
   */
  stateDir?: string;
  logger?: SandboxLogger;
}

/**
 * Per-run OCI container driver. Each `start()` creates a container whose
 * only process is `sleep <lifetime>` (RUNNER_SANDBOX_MAX_LIFETIME,
 * default 6h), then starts it; `exec()` runs commands in it with `docker
 * exec`, and `stop()` removes it. Containers are created with `--rm`, so
 * one whose keep-alive ran out removes itself.
 *
 * Every call addresses the container by its name,
 * `mergecrew-<runId>-<8 hex>`, never by id: the Docker API proxy in
 * docker-compose.prod.yml only allows per-container calls on names of
 * that shape.
 *
 * Container hardening (#557):
 *   --user <uid>:<gid>       the supervisor's own ids (10003 in prod
 *                            compose), or 1001:1001 under a root
 *                            supervisor; see dockerSandboxIds
 *   --read-only + tmpfs (exec, nosuid, nodev) for /tmp and /home/mergecrew
 *   --network none           (or the internal sandbox network behind the
 *                             egress proxy when the step has egress hosts)
 *   --cap-drop ALL
 *   --security-opt no-new-privileges
 *   --pids-limit / --memory / --cpus from SandboxStartOpts.resources
 *
 * Filesystem I/O uses the host-side mount path (same approach as
 * ProcessDriver) — the bind mount makes the container's `/workspace`
 * the same bytes as the host workspace dir, so we don't need `docker
 * cp` for skill-level reads/writes.
 */
export class DockerDriver implements SandboxDriver {
  readonly name = 'docker';
  private readonly defaultImage: string;
  private readonly ociRuntime: string | undefined;
  private readonly bin: string;
  private readonly egressProxy: DockerDriverOpts['egressProxy'];
  private readonly egressNetwork: string | undefined;
  private readonly dnsResolver: string | undefined;
  private readonly allowedMountRoots: string[];
  private readonly limits: SandboxLimits;
  private readonly allowedImagePrefixes: string[] | null;
  private readonly maxLifetimeMs: number;
  private readonly disk: {
    minFreeBytes: number;
    maxWorkspaceBytes: number;
    checkIntervalMs: number;
  };
  private readonly logger?: DockerDriverOpts['logger'];
  private readonly stateDir: string;
  /**
   * Environment for the docker CLI: only what it needs to reach the
   * daemon (or the API proxy), never the supervisor's own credentials.
   */
  private readonly cliEnv: Record<string, string>;

  // Map sandbox name → host workspace path for fs-bridge ops.
  private readonly workspaces = new Map<string, string>();
  // Map sandbox name → per-sandbox state (command timeout, stop reason,
  // and the egress hosts its commands' proxy credentials carry).
  private readonly sandboxes = new Map<
    string,
    { timeoutMs?: number; stoppedReason?: string; egress?: SandboxEgressGrant }
  >();

  constructor(opts: DockerDriverOpts = {}) {
    this.defaultImage = opts.defaultImage ?? SANDBOX_SETTINGS_DEFAULTS.defaultImage;
    this.ociRuntime = opts.ociRuntime;
    this.bin = opts.dockerBin ?? 'docker';
    this.egressProxy = opts.egressProxy;
    this.egressNetwork = opts.egressProxy ? undefined : opts.egressNetwork;
    this.dnsResolver = opts.egressProxy ? undefined : opts.dnsResolver;
    this.allowedMountRoots =
      opts.allowedMountRoots ??
      [process.env.RUNNER_WORKSPACE_ROOT, sandboxCacheRootFromEnv(process.env)].filter(
        (r): r is string => typeof r === 'string' && r.length > 0,
      );
    this.limits = opts.limits ?? {};
    this.allowedImagePrefixes = opts.allowedImagePrefixes ?? null;
    this.maxLifetimeMs =
      opts.maxLifetimeMs && opts.maxLifetimeMs > 0
        ? opts.maxLifetimeMs
        : DEFAULT_SANDBOX_MAX_LIFETIME_MS;
    this.disk = {
      minFreeBytes: opts.disk?.minFreeBytes ?? 0,
      maxWorkspaceBytes: opts.disk?.maxWorkspaceBytes ?? 0,
      checkIntervalMs: opts.disk?.checkIntervalMs ?? 5000,
    };
    this.logger = opts.logger;
    this.stateDir =
      opts.stateDir ??
      path.join(
        process.env.RUNNER_WORKSPACE_ROOT || path.join(os.tmpdir(), 'mergecrew-work'),
        '.sandboxes',
      );
    this.cliEnv = dockerCliEnv(process.env);
  }

  /** Record a sandbox name before its container exists, for the orphan sweep. */
  private async remember(name: string): Promise<void> {
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(this.stateDir, name), '', { mode: 0o600 });
  }

  private async forget(name: string): Promise<void> {
    await fs.rm(path.join(this.stateDir, name), { force: true }).catch(() => undefined);
  }

  /** Sandbox names recorded in the state directory. */
  private async rememberedNames(): Promise<string[]> {
    const entries = await fs.readdir(this.stateDir).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return [] as string[];
      throw err;
    });
    return entries.filter((n) => SANDBOX_NAME_SHAPE.test(n));
  }

  /** execa options for every docker CLI call. */
  private cli(extra: Record<string, unknown> = {}) {
    return { reject: false, env: this.cliEnv, extendEnv: false, ...extra };
  }

  async start(opts: SandboxStartOpts): Promise<SandboxHandle> {
    const stat = await fs.stat(opts.workspacePath).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`workspacePath does not exist: ${opts.workspacePath}`);
    }
    // Threat T-2 (#554): the sandbox process runs as `dockerSandboxIds()`
    // (set below via --user), and the bind-mounted workspace must be
    // owned by that uid for it to read and write it. Best-effort
    // recursive chown: it warns instead of failing when the supervisor
    // can't chown (files another uid left behind), so operators can
    // debug without staring at opaque EACCES errors inside the
    // container. See docs/runners.md#runner-workspace-images.
    await chownWorkspaceForSandbox(opts.workspacePath, this.logger).catch(() => {});
    const image = opts.image ?? this.defaultImage;
    assertValidImageRef(image);
    if (
      opts.image &&
      opts.image !== this.defaultImage &&
      !imageAllowed(opts.image, this.allowedImagePrefixes)
    ) {
      throw new SandboxPolicyError(
        `image ${JSON.stringify(opts.image)} is not from an allowed registry (RUNNER_SANDBOX_IMAGE_REGISTRIES)`,
      );
    }
    const { resources, clamped } = clampResources(opts.resources, this.limits);
    if (clamped.length > 0) {
      this.logger?.warn(
        {
          event: 'sandbox.resources_clamped',
          runId: opts.runId,
          projectId: opts.projectId,
          clamped,
        },
        'sandbox resources clamped to the operator ceilings',
      );
    }
    opts = { ...opts, resources };
    // Every later call addresses the sandbox by this name (never by
    // container id), so the Docker API proxy can limit start / exec /
    // inspect / kill / remove to sandbox containers by name pattern.
    // That is also why the container is created and then started by
    // name, instead of `docker run` (which starts it by id).
    const name = `mergecrew-${opts.runId}-${randomUUID().slice(0, 8)}`;
    const egress = this.egressPlan(opts);
    if (egress.unavailable) {
      this.logger?.warn(
        {
          event: 'sandbox.egress_unavailable',
          runId: opts.runId,
          stepId: opts.stepId,
          projectId: opts.projectId,
          hosts: egress.unavailable.length,
        },
        'the project allows sandbox egress (runner.egress.allow) but this runner has no egress proxy configured; the sandbox runs with --network none (docs/runners.md#network-egress)',
      );
    }
    const args = this.buildCreateArgs(name, image, opts);
    assertSafeRunArgs(args, {
      allowedMountRoots: [opts.workspacePath, ...this.allowedMountRoots],
      allowedNetworks: this.allowedNetworks(),
    });
    await this.remember(name);

    // Cold-start timer (#565 dogfood gate). The bake-report aggregates
    // these per-day to compare process vs docker driver latency
    // overhead. We measure create + start only — chown is bounded by
    // workspace size and gets its own warning when slow.
    const startedAt = Date.now();
    const created = await execa(this.bin, args, this.cli());
    if (created.exitCode !== 0) {
      await this.discard(name);
      throw new Error(
        `docker create failed (exit ${created.exitCode}): ${(created.stderr ?? '').toString().trim()}`,
      );
    }
    const started = await execa(this.bin, ['start', name], this.cli());
    if (started.exitCode !== 0) {
      await this.discard(name);
      throw new Error(
        `docker start failed (exit ${started.exitCode}): ${(started.stderr ?? '').toString().trim()}`,
      );
    }
    const durationMs = Date.now() - startedAt;
    const containerId = created.stdout.toString().trim();
    this.workspaces.set(name, opts.workspacePath);
    this.sandboxes.set(name, {
      timeoutMs: resources.timeoutMs,
      ...(egress.grant ? { egress: egress.grant } : {}),
    });
    this.logger?.info(
      {
        event: 'sandbox.cold_start',
        driver: 'docker',
        runId: opts.runId,
        projectId: opts.projectId,
        organizationId: opts.organizationId,
        containerId,
        name,
        image,
        ociRuntime: this.ociRuntime,
        network: egress.network,
        egressHosts: egress.grant?.hosts.length,
        durationMs,
      },
      'sandbox started',
    );

    return {
      id: name,
      driver: this.name,
      workspacePath: CONTAINER_WORKSPACE,
    };
  }

  async exec(handle: SandboxHandle, opts: ExecOpts): Promise<ExecResult> {
    const state = this.sandboxes.get(handle.id);
    if (state?.stoppedReason) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: state.stoppedReason,
        timedOut: false,
        signal: null,
      };
    }
    const args = ['exec'];
    // The sandbox-wide timeout (runner.resources.timeout, capped by the
    // operator) bounds every command; a caller may ask for less.
    const timeout = effectiveTimeoutMs(opts.timeoutMs, state?.timeoutMs);
    // Egress proxy settings go last so a caller's env can't override
    // them (on the internal network there is nowhere else to go, so a
    // stray HTTPS_PROXY would only break installs).
    // HOME points at the sandbox's writable home (a tmpfs, see
    // buildCreateArgs). The sandbox user has no passwd entry, so without
    // it HOME is `/`, which is read-only: npm, pip, go and cargo then
    // fail to create their caches. A caller may set its own HOME.
    const env = {
      HOME: SANDBOX_HOME,
      ...(opts.env ?? {}),
      ...this.egressEnv(state?.egress, timeout),
    };
    if (Object.keys(env).length > 0) {
      // docker exec doesn't inherit the supervisor process.env (it
      // starts from the container's image-supplied env), so the env
      // scrub (#561) is structural here. We still warn when a caller
      // explicitly passes a sensitive-prefix key — the supervisor
      // might be doing it intentionally, but it should be visible.
      for (const [k, v] of Object.entries(env)) {
        const prefix = classifySensitiveKey(k);
        if (prefix) {
          this.logger?.warn(
            { key: k, prefix, sandbox: handle.id },
            'sandbox env contains a sensitive prefix — verify this is project-scoped, not supervisor-scope',
          );
        }
        args.push('-e', `${k}=${v}`);
      }
    }
    if (opts.cwd) {
      const cwd = path.posix.isAbsolute(opts.cwd)
        ? opts.cwd
        : path.posix.join(CONTAINER_WORKSPACE, opts.cwd);
      args.push('--workdir', cwd);
    }
    args.push(handle.id, opts.cmd, ...opts.args);

    const host = this.workspaces.get(handle.id);
    const watcher = this.watchFreeSpace(handle, host);
    const result = await execa(this.bin, args, {
      ...this.cli(),
      timeout,
      signal: opts.signal,
      stdout: 'pipe',
      stderr: 'pipe',
    })
      .finally(() => watcher.stop())
      .catch((err: any) => {
        // execa throws on signal/timeout when `reject: true`. With reject:false
        // it returns the result instead, but be defensive in case the docker
        // CLI itself fails to launch.
        return {
          exitCode: 1,
          stdout: '',
          stderr: String(err?.message ?? err),
          timedOut: false,
          signal: null,
          failed: true,
        } as any;
      });
    const exitCode = result.exitCode ?? (result.failed ? 1 : 0);
    // OOM detection (#565 dogfood gate). Exit code 137 = SIGKILL,
    // which on a cgroup-limited container almost always means the
    // kernel OOM-killer hit a memory budget. Confirm via `docker
    // inspect` when we can — operators want to distinguish "your
    // build OOM'd" from "we sent SIGKILL on timeout" because they
    // demand different remediations (raise --memory vs. raise
    // --timeout). Inspect is best-effort: if it fails or the
    // container is already gone, the suspect signal is still
    // useful, so emit it either way.
    if (exitCode === 137) {
      let containerOomKilled: boolean | null = null;
      try {
        const inspect = await execa(
          this.bin,
          ['inspect', '--type', 'container', '--format', '{{.State.OOMKilled}}', handle.id],
          this.cli(),
        );
        const raw = (typeof inspect.stdout === 'string' ? inspect.stdout : '').trim();
        if (raw === 'true') containerOomKilled = true;
        else if (raw === 'false') containerOomKilled = false;
      } catch {
        // Inspect failed (container already removed, daemon hiccup) —
        // suspect signal is the best we can do; report as null.
      }
      this.logger?.warn(
        {
          event: 'sandbox.oom_suspected',
          driver: 'docker',
          containerId: handle.id,
          exitCode,
          containerOomKilled,
          cmd: opts.cmd,
        },
        'sandbox OOM suspected',
      );
    }
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';
    const diskReason = (await watcher.check()) ?? (await this.workspaceSizeReason(host));
    if (diskReason) {
      await this.stopForDisk(handle, diskReason, opts.cmd);
      return {
        exitCode: exitCode === 0 ? 1 : exitCode,
        stdout,
        stderr: stderr ? `${stderr}\n${diskReason}` : diskReason,
        timedOut: Boolean((result as any).timedOut),
        signal: (result as any).signal ?? null,
      };
    }
    return {
      exitCode,
      stdout,
      stderr,
      timedOut: Boolean((result as any).timedOut),
      signal: (result as any).signal ?? null,
    };
  }

  /**
   * Poll free space on the workspace filesystem while a command runs and
   * kill the sandbox as soon as it drops below the floor, so one build
   * can't fill the host disk.
   */
  private watchFreeSpace(
    handle: SandboxHandle,
    host: string | undefined,
  ): { stop(): void; check(): Promise<string | undefined> } {
    const min = this.disk.minFreeBytes;
    let reason: string | undefined;
    const check = async (): Promise<string | undefined> => {
      if (reason || !host || !(min > 0)) return reason;
      try {
        const st = await fs.statfs(host);
        const free = Number(st.bavail) * Number(st.bsize);
        if (free < min) {
          reason = `sandbox stopped: free disk space on the workspace volume fell below ${formatBytes(min)} (${formatBytes(free)} left)`;
          await execa(this.bin, ['kill', handle.id], this.cli()).catch(() => undefined);
        }
      } catch {
        // statfs unavailable: no guard rather than a failed command
      }
      return reason;
    };
    if (!host || !(min > 0)) return { stop: () => undefined, check };
    const timer = setInterval(() => void check(), this.disk.checkIntervalMs);
    timer.unref?.();
    return { stop: () => clearInterval(timer), check };
  }

  /** After a command: is the workspace larger than the per-sandbox ceiling? */
  private async workspaceSizeReason(host: string | undefined): Promise<string | undefined> {
    const max = this.disk.maxWorkspaceBytes;
    if (!host || !(max > 0)) return undefined;
    try {
      const { stdout } = await execFileAsync('du', ['-sk', '-x', host], {
        timeout: 60_000,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      const kib = Number(String(stdout).trim().split(/\s+/)[0]);
      if (Number.isFinite(kib) && kib * 1024 > max) {
        return `sandbox stopped: the workspace grew to ${formatBytes(kib * 1024)}, over the ${formatBytes(max)} limit`;
      }
    } catch {
      // du failed or timed out: skip this check
    }
    return undefined;
  }

  private async stopForDisk(handle: SandboxHandle, reason: string, cmd: string): Promise<void> {
    const state = this.sandboxes.get(handle.id) ?? {};
    state.stoppedReason = reason;
    this.sandboxes.set(handle.id, state);
    this.logger?.warn(
      {
        event: 'sandbox.disk_limit',
        driver: 'docker',
        sandbox: handle.id,
        cmd,
      },
      reason,
    );
    await execa(this.bin, ['kill', handle.id], this.cli()).catch(() => undefined);
  }

  async readFile(handle: SandboxHandle, relPath: string): Promise<Buffer> {
    const host = this.resolveHost(handle, relPath);
    // Symlink-safe, realpath-confined read (O_NOFOLLOW, git metadata
    // denied). The textual check in resolveHost keeps the historical
    // error messages for the common cases.
    return safeReadWorkspaceFile(host, relPath);
  }

  async writeFile(handle: SandboxHandle, relPath: string, data: Buffer | string): Promise<void> {
    const host = this.resolveHost(handle, relPath);
    await safeWriteWorkspaceFile(host, relPath, data);
  }

  async kill(handle: SandboxHandle, _signal?: NodeJS.Signals): Promise<void> {
    await execa(this.bin, ['kill', handle.id], this.cli());
  }

  async stop(handle: SandboxHandle): Promise<void> {
    const rm = await execa(this.bin, ['rm', '-f', handle.id], this.cli());
    this.workspaces.delete(handle.id);
    this.sandboxes.delete(handle.id);
    // Keep the record when removal failed, so the orphan sweep retries.
    if (rm.exitCode === 0 || isNoSuchContainer(rm.stderr, handle.id)) await this.forget(handle.id);
  }

  /** Remove a sandbox whose create or start failed; keep its record if that fails too. */
  private async discard(name: string): Promise<void> {
    const rm = await execa(this.bin, ['rm', '-f', name], this.cli()).catch(() => null);
    if (rm && (rm.exitCode === 0 || isNoSuchContainer(rm.stderr, name))) await this.forget(name);
  }

  /**
   * Remove sandbox containers left behind by a previous supervisor
   * process — OOM, kernel panic, `docker compose down` while a step
   * was in flight (#831) — and ones still running past the lifetime
   * bound.
   *
   * Candidates are the names the driver recorded in its state directory
   * when it created each sandbox (see `stateDir`); the runner never lists
   * the host's containers (the Docker API proxy doesn't allow it). Their
   * state and finish time come from `docker inspect`'s default JSON
   * output, by name. Which ones qualify is decided by `classifyOrphan`
   * (our name prefix AND label; exited / dead / never-started ones
   * older than `maxAgeMs`; running ones older than `maxRunningAgeMs`).
   * Finished containers go with a plain `docker rm` (no `-f`), so one
   * restarted in the meantime is never killed. A record whose container
   * no longer exists (removed by `--rm` when its keep-alive ran out, or
   * by hand) is dropped.
   *
   * Works on Docker CLI 20.10 and newer (and Podman). Best-effort: a
   * failing inspect / rm is warn-logged and the sweep never throws.
   * Capped at `maxRemovals` so a pathological pileup can't block
   * startup.
   *
   * Called from the runner's main.ts once at startup, before the BullMQ
   * worker starts consuming, and then every 15 minutes.
   */
  async purgeOrphans(
    opts: {
      maxAgeMs?: number;
      /**
       * Also remove sandbox containers still running after this long
       * (default: the lifetime bound plus 15 minutes). They outlived
       * any step, so their supervisor is gone.
       */
      maxRunningAgeMs?: number;
      maxRemovals?: number;
      now?: () => number;
    } = {},
  ): Promise<{ candidates: number; removed: number; skippedRecent: number }> {
    const maxAgeMs = opts.maxAgeMs ?? 60 * 60 * 1000;
    const maxRunningAgeMs = opts.maxRunningAgeMs ?? this.maxLifetimeMs + 15 * 60 * 1000;
    const maxRemovals = opts.maxRemovals ?? 100;
    const now = opts.now ?? (() => Date.now());
    const empty = { candidates: 0, removed: 0, skippedRecent: 0 };
    const failed = (step: string, stderr: unknown, extra: Record<string, unknown> = {}) => {
      this.logger?.warn(
        {
          event: 'runner.orphan_sweep_failed',
          step,
          stderr: String(stderr ?? '').trim().slice(0, 500),
          ...extra,
        },
        `orphan sweep: ${step} failed; finished sandbox containers were NOT cleaned up and will accumulate until a later sweep succeeds`,
      );
    };

    let names: string[];
    try {
      names = await this.rememberedNames();
    } catch (err) {
      failed('read state dir', (err as Error)?.message ?? err, { stateDir: this.stateDir });
      return empty;
    }
    // Sandboxes this process is using right now are never candidates.
    names = names.filter((n) => !this.workspaces.has(n));
    if (names.length === 0) {
      this.logger?.info(
        { event: 'runner.orphan_sweep', candidates: 0, removed: 0, skippedRecent: 0 },
        'orphan sweep complete',
      );
      return empty;
    }

    const inspected: InspectedContainer[] = [];
    for (let i = 0; i < names.length; i += INSPECT_BATCH) {
      const batch = names.slice(i, i + INSPECT_BATCH);
      const inspect = await execa(
        this.bin,
        ['inspect', '--type', 'container', ...batch],
        this.cli(),
      );
      // A missing container makes inspect exit non-zero while still
      // printing the others; use whatever parses.
      const parsed = parseInspectOutput(String(inspect.stdout ?? ''));
      if (!parsed) {
        failed('docker inspect', inspect.stderr ?? (inspect as { message?: string }).message, {
          exitCode: inspect.exitCode,
        });
        return empty;
      }
      inspected.push(...parsed);
      // Drop records of containers the daemon says no longer exist.
      const found = new Set(parsed.map((c) => c.name));
      for (const n of batch) {
        if (!found.has(n) && isNoSuchContainer(inspect.stderr, n)) await this.forget(n);
      }
    }

    const eligible: InspectedContainer[] = [];
    let skippedRecent = 0;
    let skippedUnknownAge = 0;
    const nowMs = now();
    for (const c of inspected) {
      const verdict = classifyOrphan(c, nowMs, maxAgeMs, maxRunningAgeMs);
      if (verdict.kind === 'remove') eligible.push(c);
      else if (verdict.kind === 'recent') skippedRecent += 1;
      else if (verdict.reason === 'unknown_age') skippedUnknownAge += 1;
    }
    if (skippedUnknownAge > 0) {
      this.logger?.warn(
        {
          event: 'runner.orphan_sweep_unknown_age',
          count: skippedUnknownAge,
        },
        'orphan sweep: kept sandbox containers whose finish time could not be read',
      );
    }

    const toRemove = eligible.slice(0, maxRemovals);
    let removed = 0;
    for (const c of toRemove) {
      // Plain `rm` for finished containers (a container restarted in the
      // meantime makes it fail instead of being killed); `rm -f` only for
      // the ones past the running-age bound.
      const rm = await execa(
        this.bin,
        c.running ? ['rm', '-f', c.name] : ['rm', c.name],
        this.cli(),
      );
      if (rm.exitCode === 0 || isNoSuchContainer(rm.stderr, c.name)) {
        removed += 1;
        await this.forget(c.name);
      } else {
        this.logger?.warn(
          {
            event: 'runner.orphan_rm_failed',
            name: c.name,
            stderr: String(rm.stderr ?? '')
              .trim()
              .slice(0, 500),
          },
          'orphan sweep: docker rm failed',
        );
      }
    }
    this.logger?.info(
      {
        event: 'runner.orphan_sweep',
        candidates: eligible.length,
        removed,
        skippedRecent,
        skippedUnknownAge: skippedUnknownAge || undefined,
        cappedAt: toRemove.length < eligible.length ? maxRemovals : undefined,
      },
      'orphan sweep complete',
    );
    return { candidates: eligible.length, removed, skippedRecent };
  }

  /** The `docker create` argv for a sandbox. Exposed for tests. */
  buildCreateArgs(name: string, image: string, opts: SandboxStartOpts): string[] {
    const args = ['create', '--name', name, '--rm'];

    const { uid, gid } = dockerSandboxIds();
    args.push('--user', `${uid}:${gid}`);
    args.push('--read-only');
    // `exec`: Docker mounts --tmpfs noexec by default, which breaks
    // toolchains that run what they just built or installed there:
    // `go test` runs its test binaries from /tmp, mise and `pip
    // install --user` put executables in the home directory. The
    // writable checkout at /workspace is executable anyway.
    args.push('--tmpfs', '/tmp:rw,exec,size=512m,mode=1777');
    args.push('--tmpfs', `${SANDBOX_HOME}:rw,exec,size=512m,uid=${uid},gid=${gid}`);
    args.push('--volume', `${opts.workspacePath}:${CONTAINER_WORKSPACE}:rw`);
    // Git metadata is read-only inside the sandbox. The supervisor runs
    // git (add / commit / push) against this directory, so sandboxed
    // build and test processes must not be able to plant hooks, config
    // (fsmonitor, filters, includes, credential helpers) or alternates
    // there. Only mounted when `.git` is a real directory — a symlink or
    // gitfile would make docker resolve it outside the workspace.
    const gitDir = path.join(opts.workspacePath, '.git');
    const gitStat = (() => {
      try {
        return lstatSync(gitDir);
      } catch {
        return null;
      }
    })();
    if (gitStat?.isDirectory()) {
      args.push('--volume', `${gitDir}:${CONTAINER_WORKSPACE}/.git:ro`);
    }
    // Per-project cache mounts (#572). Listed after the workspace so a
    // misconfigured cache.paths can't shadow `/workspace`.
    for (const cache of opts.cacheMounts ?? []) {
      args.push('--volume', `${cache.hostPath}:${cache.containerPath}:rw`);
    }
    args.push('--workdir', CONTAINER_WORKSPACE);
    // Egress posture. Default-deny is the safe baseline: `--network
    // none` means no outbound at all. A step with egress hosts joins the
    // internal sandbox network, whose only way out is the egress proxy
    // (see egressPlan). Without a configured proxy the sandbox stays on
    // `none` even when the project allows hosts: better no outbound
    // than full outbound.
    const egress = this.egressPlan(opts);
    args.push('--network', egress.network);
    if (egress.dns) args.push('--dns', egress.dns);
    args.push('--cap-drop', 'ALL');
    args.push('--security-opt', 'no-new-privileges');
    args.push('--label', `${SANDBOX_RUN_LABEL}=${opts.runId}`);
    args.push('--label', `mergecrew.projectId=${opts.projectId}`);
    args.push('--label', `mergecrew.organizationId=${opts.organizationId}`);

    const r = opts.resources ?? {};
    if (r.cpu != null) args.push('--cpus', String(r.cpu));
    if (r.memoryMb != null) args.push('--memory', `${r.memoryMb}m`);
    if (r.pids != null) args.push('--pids-limit', String(r.pids));
    args.push('--ulimit', 'nofile=1024:1024');

    if (this.ociRuntime) args.push('--runtime', this.ociRuntime);

    args.push(image);
    // Keep the container alive between exec calls, for at most the
    // operator's lifetime bound: when `sleep` (PID 1) exits, the
    // container and everything still running in it stop (and `--rm`
    // removes it), even if the supervisor that started it is gone.
    args.push('sleep', String(Math.max(1, Math.ceil(this.maxLifetimeMs / 1000))));
    return args;
  }

  /** Values `--network` may take for this driver's sandboxes. */
  private allowedNetworks(): string[] {
    if (this.egressProxy) return ['none', this.egressProxy.network];
    if (this.egressNetwork) return ['none', this.egressNetwork];
    return ['none'];
  }

  /**
   * Which network a sandbox joins and which hosts its commands may
   * reach through the proxy.
   *
   *   - egress proxy configured: the project's `runner.egress.allow` plus
   *     the package registries for its stack (`egressDefaultHosts`). Any
   *     host: the internal sandbox network; none: `--network none`.
   *   - deprecated egress network: the project's allowlist only, as
   *     before the proxy.
   *   - neither: `--network none`, and `unavailable` lists the hosts the
   *     project asked for so start() can warn.
   */
  private egressPlan(opts: SandboxStartOpts): {
    network: string;
    dns?: string;
    grant?: SandboxEgressGrant;
    unavailable?: string[];
  } {
    const allow = opts.egressAllowlist ?? [];
    if (this.egressProxy) {
      const hosts = normalizeEgressHosts([...allow, ...(opts.egressDefaultHosts ?? [])]);
      if (hosts.length === 0) return { network: 'none' };
      return {
        network: this.egressProxy.network,
        grant: {
          hosts,
          runId: opts.runId,
          ...(opts.stepId ? { stepId: opts.stepId } : {}),
          projectId: opts.projectId,
          organizationId: opts.organizationId,
        },
      };
    }
    if (allow.length > 0 && this.egressNetwork) {
      return {
        network: this.egressNetwork,
        ...(this.dnsResolver ? { dns: this.dnsResolver } : {}),
      };
    }
    if (allow.length > 0) return { network: 'none', unavailable: allow };
    return { network: 'none' };
  }

  /**
   * Proxy environment for one command, with a credential that expires a
   * few minutes after the command's own timeout (or the sandbox lifetime
   * when it has none), so a leaked credential doesn't stay useful.
   */
  private egressEnv(
    grant: SandboxEgressGrant | undefined,
    timeoutMs: number | undefined,
  ): Record<string, string> {
    if (!grant || !this.egressProxy) return {};
    const ttlMs =
      Math.min(timeoutMs ?? this.maxLifetimeMs, this.maxLifetimeMs) + EGRESS_CREDENTIAL_SLACK_MS;
    const credential = signEgressCredential(
      { ...grant, exp: Math.ceil((Date.now() + ttlMs) / 1000) },
      this.egressProxy.secret,
    );
    return egressProxyEnv(this.egressProxy.proxyUrl, credential);
  }

  /**
   * Textual pre-check for sandbox file I/O. Returns the host workspace
   * ROOT (not the joined path): the actual open goes through
   * `safeReadWorkspaceFile` / `safeWriteWorkspaceFile`, which realpath
   * every component, refuse symlinks in the final component
   * (`O_NOFOLLOW`), and deny `.git/**`, `.gitmodules`, `.gitattributes`.
   */
  private resolveHost(handle: SandboxHandle, relPath: string): string {
    const host = this.workspaces.get(handle.id);
    if (!host) throw new Error(`unknown sandbox handle: ${handle.id}`);
    assertTextuallyInside(host, relPath);
    return host;
  }
}

/** The sandbox user's home: a writable tmpfs (caches, `pip install --user`). */
export const SANDBOX_HOME = '/home/mergecrew';

/** Variables the docker / podman CLI reads to find and talk to the daemon. */
const DOCKER_CLI_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION',
  'XDG_RUNTIME_DIR',
  'CONTAINER_HOST',
  'CONTAINERS_CONF',
];

/** The docker CLI's environment: daemon connection settings only. */
export function dockerCliEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of DOCKER_CLI_ENV_KEYS) {
    const v = env[k];
    if (typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

/** True when the docker CLI's stderr says `name` doesn't exist. */
export function isNoSuchContainer(stderr: unknown, name: string): boolean {
  return String(stderr ?? '')
    .split('\n')
    .some((line) => /no such (container|object)/i.test(line) && line.includes(name));
}

/** Smallest positive of the two timeouts, or 0 (none). */
export function effectiveTimeoutMs(
  callMs: number | undefined,
  sandboxMs: number | undefined,
): number {
  const vals = [callMs, sandboxMs].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
  );
  return vals.length > 0 ? Math.min(...vals) : 0;
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MiB`;
  return `${Math.max(0, Math.round(n / 1024))} KiB`;
}
