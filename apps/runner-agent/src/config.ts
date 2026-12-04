/**
 * Agent config resolution (V2.af / #764 + #774).
 *
 * Flags override env, env overrides defaults. At least one token +
 * an API URL are required for any non-dry-run mode; the agent
 * refuses to start without them.
 *
 * Multi-token (#774): one process can host pollers for multiple
 * orgs simultaneously — e.g. a homelab box that serves both your
 * personal + work tenants. Tokens still belong to exactly one org
 * each; the agent runs one independent poller per token. Specify
 * multiple by repeating `--token`, or by passing
 * `MERGECREW_AGENT_TOKENS=a,b,c`. The legacy singular
 * `MERGECREW_AGENT_TOKEN` env continues to work for one-token
 * deployments.
 *
 * Token is hashed at the server (ADR-0004); the agent only ever
 * holds the plaintext bearer to attach as `Authorization: Bearer
 * <token>`.
 *
 * Agents launched per step (GitHub Actions, Fargate BYO) are given a
 * one-time exchange code (`mcx_…`) in place of a token. The poller
 * trades it for its token at startup (see `exchangeCodeForToken`).
 */
import os from 'node:os';
import path from 'node:path';

/**
 * Where a `docker`-driver agent keeps per-run workspaces by default.
 * The sandbox containers it starts are created by the host's Docker
 * daemon, which bind-mounts this path *from the host*. So when the
 * agent itself runs in a container, the host directory must be mounted
 * at the same path (`-v /var/lib/mergecrew-runner:/var/lib/mergecrew-runner`)
 * or the sandbox sees an empty directory.
 */
export const DOCKER_WORKSPACE_ROOT = '/var/lib/mergecrew-runner';

/** Default workspace root for an agent with this driver. */
export function defaultWorkspaceRoot(driver: 'process' | 'docker'): string {
  return driver === 'docker'
    ? DOCKER_WORKSPACE_ROOT
    : path.join(os.tmpdir(), 'mergecrew-runner-agent');
}

export interface AgentConfig {
  /**
   * One or more bearer tokens (one per org). Each token spawns its
   * own poller that loops independently of the others.
   */
  tokens: string[];
  /** API base URL — e.g. https://mergecrew.dev or http://localhost:4000. */
  apiUrl: string;
  /** Friendly name surfaced in the org's agent list. Defaults to os.hostname(). */
  name: string;
  /** Sandbox driver to use locally for received jobs. */
  driver: 'process' | 'docker';
  /** Print the resolved config and exit. */
  dryRun: boolean;
  /**
   * Per-token job concurrency — how many jobs each poller will
   * process simultaneously. Total in-flight = concurrency × tokens.length.
   */
  concurrency: number;
  /**
   * Directory for per-run workspaces (`--workspace-root` /
   * MERGECREW_AGENT_WORKSPACE_ROOT). Defaults by driver, see
   * `defaultWorkspaceRoot`.
   */
  workspaceRoot: string;
}

export interface ResolveArgs {
  argv: string[];
  env: NodeJS.ProcessEnv;
  hostname: () => string;
}

function flagValue(argv: string[], name: string): string | undefined {
  // Supports both `--name value` and `--name=value`.
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === name) return argv[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

function allFlagValues(argv: string[], name: string): string[] {
  // Collects every occurrence of `--name value` / `--name=value`.
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === name) {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
    } else if (a.startsWith(`${name}=`)) {
      out.push(a.slice(name.length + 1));
    }
  }
  return out;
}

function flagPresent(argv: string[], name: string): boolean {
  return argv.includes(name);
}

export function resolveAgentConfig({ argv, env, hostname }: ResolveArgs): AgentConfig {
  // Token resolution (#774):
  //   1. Repeated --token / --token= on the CLI wins entirely.
  //   2. Otherwise MERGECREW_AGENT_TOKENS (comma-separated) wins.
  //   3. Otherwise the legacy singular MERGECREW_AGENT_TOKEN.
  //   4. Default = []. assertConfigUsable raises if non-dry-run.
  const cliTokens = allFlagValues(argv, '--token');
  let tokens: string[];
  if (cliTokens.length > 0) {
    tokens = cliTokens;
  } else if (env.MERGECREW_AGENT_TOKENS) {
    tokens = env.MERGECREW_AGENT_TOKENS.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (env.MERGECREW_AGENT_TOKEN) {
    tokens = [env.MERGECREW_AGENT_TOKEN];
  } else {
    tokens = [];
  }

  const apiUrl =
    flagValue(argv, '--api-url') ??
    env.MERGECREW_API_URL ??
    '';
  const name = flagValue(argv, '--name') ?? env.MERGECREW_AGENT_NAME ?? hostname();
  const driverRaw =
    flagValue(argv, '--driver') ?? env.MERGECREW_AGENT_DRIVER ?? 'docker';
  if (driverRaw !== 'process' && driverRaw !== 'docker') {
    throw new Error(
      `invalid --driver "${driverRaw}" — expected 'process' or 'docker'`,
    );
  }
  const dryRun = flagPresent(argv, '--dry-run') || env.MERGECREW_AGENT_DRY_RUN === '1';
  const concurrency = Math.max(
    1,
    Number(flagValue(argv, '--concurrency') ?? env.MERGECREW_AGENT_CONCURRENCY ?? '1'),
  );
  const workspaceRoot =
    flagValue(argv, '--workspace-root') ??
    (env.MERGECREW_AGENT_WORKSPACE_ROOT?.trim() || defaultWorkspaceRoot(driverRaw));
  if (!path.isAbsolute(workspaceRoot)) {
    throw new Error(`invalid --workspace-root "${workspaceRoot}" — must be an absolute path`);
  }
  return { tokens, apiUrl, name, driver: driverRaw, dryRun, concurrency, workspaceRoot };
}

/**
 * Best-effort token prefix for display — matches the `mca_<orgSlug>_<6>`
 * shape stored server-side (ADR-0004) but never echoes the full secret.
 * Falls back to a short hash-y view if the token doesn't match the shape.
 */
export function tokenPrefix(token: string): string {
  if (!token) return '<unset>';
  const m = token.match(/^(mc[ax]_[a-z0-9-]+_[A-Z0-9]{1,6})/i);
  if (m && m[1]) return m[1];
  return token.length <= 8 ? '****' : `${token.slice(0, 4)}…${token.slice(-2)}`;
}

/** Assertion suitable for non-dry-run startup. Throws on missing required fields. */
export function assertConfigUsable(cfg: AgentConfig): void {
  const missing: string[] = [];
  if (cfg.tokens.length === 0) {
    missing.push('--token / MERGECREW_AGENT_TOKEN(S) (at least one)');
  }
  if (!cfg.apiUrl) missing.push('--api-url (or MERGECREW_API_URL)');
  if (missing.length > 0) {
    throw new Error(`missing required config: ${missing.join(', ')}`);
  }
  try {
    new URL(cfg.apiUrl);
  } catch {
    throw new Error(`invalid --api-url "${cfg.apiUrl}" — must be a URL`);
  }
}
