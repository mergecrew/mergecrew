import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import type {
  DeployHandle,
  DeployOpts,
  DeployProvider,
  DeployRefs,
  DeployResult,
  DeployStatus,
  DeployTargetRef,
  LogChunk,
} from './types.js';
import { refsForUrl, renderUrlPattern } from './url-pattern.js';

/** The workflow input carrying the deploy's correlation id. */
export const CORRELATION_INPUT = 'mergecrew_correlation_id';

/** A GitHub App installation-token request (same shape as the VCS adapter's). */
export interface ActionsTokenRequest {
  installationId: string;
  repositoryNames: string[];
  permissions: Record<string, 'read' | 'write'>;
}

export interface WorkflowDispatchRequest {
  target: DeployTargetRef;
  branch: string;
  /** Head commit of `branch`, for `${ref.sha}` in the inputs template. */
  sha: string;
  correlationId: string;
}

export interface WorkflowDispatchResult {
  /**
   * False when the workflow doesn't declare the `mergecrew_correlation_id`
   * input and the dispatch was sent again without it. The run is then
   * matched by branch and start time only.
   */
  correlationInputSent: boolean;
}

/**
 * The only supported way to build a {@link GitHubActionsProvider}
 * outside this package: `authorizeInstallation` is mandatory and must
 * throw for an installation the caller's org doesn't own.
 */
export function createBoundGitHubActionsProvider(
  cfg: GhActionsConfig & { authorizeInstallation: (installationId: string) => Promise<void> },
): GitHubActionsProvider {
  if (typeof cfg.authorizeInstallation !== 'function') {
    throw new Error('createBoundGitHubActionsProvider: authorizeInstallation is required');
  }
  return new GitHubActionsProvider(cfg);
}

export interface GhActionsConfig {
  appId: string;
  /** App private key. Not needed (may be empty) when `mintInstallationToken` is set. */
  privateKey: string;
  /**
   * Called before every installation-token mint. Must throw when the
   * installation is not allowed for the caller; the runner and API use
   * it to refuse installations that aren't bound to the target's org.
   */
  authorizeInstallation?: (installationId: string) => Promise<void>;
  /**
   * Mint installation tokens elsewhere instead of signing App JWTs
   * locally. The runner, which holds no App private key, gets its
   * tokens from the API's step credential exchange this way.
   */
  mintInstallationToken?: (req: ActionsTokenRequest) => Promise<string>;
  /**
   * Start `dispatch`-mode workflows elsewhere instead of with an
   * Actions-write token. The runner sets this so the API, which checks
   * the request against the project's stored dev target, does the
   * dispatch; the runner itself only ever reads Actions.
   */
  dispatchWorkflow?: (req: WorkflowDispatchRequest) => Promise<WorkflowDispatchResult>;
  /** Receives non-fatal problems (missing correlation input, unreadable deployment URL). */
  onWarning?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface GhTargetConfig {
  installationId: string;
  repoFullName: string;
  workflowFilename: string;
  inputsTemplate: Record<string, string>;
  /**
   * - `workflow_output`: the URL the deploy job reports as its
   *   environment URL (`environment: { name, url }`), read from the
   *   GitHub deployment that job creates. Needs the App's Deployments: Read.
   * - `pattern`: `urlPattern` with `${branch}` / `${sha}` filled in.
   * - `fixed`: `urlFixed`.
   */
  urlResolution: 'workflow_output' | 'pattern' | 'fixed';
  urlPattern?: string;
  urlFixed?: string;
  /**
   * - `'dispatch'` (default): Mergecrew calls `workflowDispatch` to start
   *   the deploy. Suits manual-button workflows (typical for prod).
   * - `'observe'`: Mergecrew does **not** dispatch; instead it waits for
   *   the operator's existing push/pull-request triggered run to appear
   *   and watches it. Suits "merge to main → CI auto-deploys" repos.
   */
  triggerMode?: 'dispatch' | 'observe';
  /**
   * How long to wait for the operator's CI to produce a matching run
   * before giving up in `observe` mode (ms). GitHub Actions typically
   * queues a run within a few seconds of the push; the default 60s
   * covers cold-runner / queue lag without hanging Mergecrew forever.
   */
  observeFindTimeoutMs?: number;
}

/**
 * GitHub Actions deploy adapter. Supports two trigger modes:
 *
 *   `triggerMode: 'dispatch'` (default)
 *     Mergecrew calls `workflowDispatch` to start the deploy. Suits
 *     manual-button workflows — typical for production where the
 *     operator wants an explicit gate.
 *
 *   `triggerMode: 'observe'` (#259)
 *     Mergecrew does **not** dispatch. It waits for the operator's
 *     existing push/pull-request triggered workflow run to appear on
 *     the agent-pushed branch and watches it. Suits the common
 *     "merge to main → CI auto-deploys" pattern; this is the path
 *     to use when a real repo already has dev deploys wired up.
 *
 * Both modes return the same `DeployHandle` shape — only the trigger
 * semantics differ. `triggerDeploy` records where the run lives, so the
 * same provider instance can then answer `getStatus` / `awaitCompletion`
 * / `fetchLogs` for it.
 */
export class GitHubActionsProvider implements DeployProvider {
  readonly id = 'github-actions' as const;
  private auth?: ReturnType<typeof createAppAuth>;
  private authorizeInstallation?: (installationId: string) => Promise<void>;
  private mintDelegated?: (req: ActionsTokenRequest) => Promise<string>;
  private dispatchDelegated?: (req: WorkflowDispatchRequest) => Promise<WorkflowDispatchResult>;
  private warn: (message: string, meta?: Record<string, unknown>) => void;

  constructor(cfg: GhActionsConfig) {
    this.mintDelegated = cfg.mintInstallationToken;
    this.dispatchDelegated = cfg.dispatchWorkflow;
    if (!this.mintDelegated)
      this.auth = createAppAuth({ appId: cfg.appId, privateKey: cfg.privateKey });
    this.authorizeInstallation = cfg.authorizeInstallation;
    this.warn = cfg.onWarning ?? (() => {});
  }

  /**
   * Installation token down-scoped to the target's single repository
   * and to the Actions API (GitHub enforces both server-side), after the
   * caller's binding check. Actions is `write` only to dispatch.
   */
  private async kit(
    cfg: GhTargetConfig,
    repoName: string,
    actions: 'read' | 'write',
  ): Promise<Octokit> {
    if (this.authorizeInstallation) await this.authorizeInstallation(String(cfg.installationId));
    const req: ActionsTokenRequest = {
      installationId: String(cfg.installationId),
      repositoryNames: [repoName],
      permissions: actionsTokenPermissions(cfg, actions),
    };
    if (this.mintDelegated) return new Octokit({ auth: await this.mintDelegated(req) });
    const r: any = await this.auth!({
      type: 'installation',
      installationId: Number(req.installationId),
      repositoryNames: req.repositoryNames,
      permissions: req.permissions,
    } as any);
    return new Octokit({ auth: r.token });
  }

  private cfgFrom(target: DeployTargetRef): GhTargetConfig {
    return target.config as unknown as GhTargetConfig;
  }

  async triggerDeploy(target: DeployTargetRef, opts: DeployOpts): Promise<DeployHandle> {
    const cfg = this.cfgFrom(target);
    const [owner, name] = (cfg.repoFullName ?? '').split('/');
    if (!owner || !name) throw new Error(`bad repoFullName ${cfg.repoFullName}`);
    const refs = { branch: opts.branch, sha: opts.ref };

    const mode = cfg.triggerMode ?? 'dispatch';
    if (mode === 'observe') {
      const kit = await this.kit(cfg, name, 'read');
      const findTimeoutMs = cfg.observeFindTimeoutMs ?? 60_000;
      const runId = await this.findRecentRunForBranch(
        kit,
        owner,
        name,
        cfg.workflowFilename,
        opts.branch,
        findTimeoutMs,
      );
      rememberRun(String(runId), {
        repoFullName: cfg.repoFullName,
        kit: Promise.resolve(kit),
        cfg,
        refs,
      });
      return {
        externalRunId: String(runId),
        targetId: target.id,
        correlationId: opts.correlationId,
      };
    }

    let kit: Octokit;
    let dispatched: WorkflowDispatchResult;
    if (this.dispatchDelegated) {
      dispatched = await this.dispatchDelegated({
        target,
        branch: opts.branch,
        sha: opts.ref,
        correlationId: opts.correlationId,
      });
      kit = await this.kit(cfg, name, 'read');
    } else {
      kit = await this.kit(cfg, name, 'write');
      dispatched = await dispatchWorkflowWith(kit, cfg, opts);
    }
    if (!dispatched.correlationInputSent) {
      this.warn(
        `workflow ${cfg.workflowFilename} does not declare the ${CORRELATION_INPUT} input; dispatched without it, matching the run by branch and start time`,
        { repoFullName: cfg.repoFullName, workflow: cfg.workflowFilename },
      );
    }

    // Find the run that matches our correlation id by polling recent runs.
    const runId = await this.findRunByCorrelation(
      kit,
      owner,
      name,
      cfg.workflowFilename,
      opts.branch,
      opts.correlationId,
    );
    rememberRun(String(runId), {
      repoFullName: cfg.repoFullName,
      kit: Promise.resolve(kit),
      cfg,
      refs,
    });
    return {
      externalRunId: String(runId),
      targetId: target.id,
      correlationId: opts.correlationId,
    };
  }

  /**
   * Start the target's `workflow_dispatch` workflow on `branch` with an
   * Actions-write token, and nothing else. The API uses this to dispatch
   * for a runner that may only read Actions.
   */
  async dispatch(
    target: DeployTargetRef,
    opts: { branch: string; sha: string; correlationId: string },
  ): Promise<WorkflowDispatchResult> {
    const cfg = this.cfgFrom(target);
    const [owner, name] = (cfg.repoFullName ?? '').split('/');
    if (!owner || !name) throw new Error(`bad repoFullName ${cfg.repoFullName}`);
    const kit = await this.kit(cfg, name, 'write');
    return dispatchWorkflowWith(kit, cfg, {
      ref: opts.sha,
      branch: opts.branch,
      correlationId: opts.correlationId,
    });
  }

  async getStatus(handle: DeployHandle): Promise<DeployStatus> {
    return this.statusByRunId(handle);
  }

  async awaitCompletion(
    handle: DeployHandle,
    timeoutMs: number,
    abort: AbortSignal,
  ): Promise<DeployResult> {
    const deadline = Date.now() + timeoutMs;
    let delay = 5_000;
    while (!abort.aborted && Date.now() < deadline) {
      const s = await this.statusByRunId(handle);
      if (s.kind === 'success' || s.kind === 'failed' || s.kind === 'cancelled') {
        const url = (s as any).url;
        return { status: s, url: url || undefined };
      }
      await sleep(Math.min(delay, deadline - Date.now()));
      delay = Math.min(delay * 1.4, 20_000);
    }
    return { status: { kind: 'failed', reason: 'timeout', finishedAt: new Date().toISOString() } };
  }

  async resolveUrlForRef(
    target: DeployTargetRef,
    ref: string,
    refs?: DeployRefs,
  ): Promise<string | null> {
    return staticUrl(this.cfgFrom(target), refsForUrl(ref, refs));
  }

  async fetchLogs(handle: DeployHandle, opts: { sinceMs?: number; tailLines?: number }): Promise<LogChunk[]> {
    // GitHub returns a zip of logs; we don't unzip in V1. Instead we stitch a
    // human-readable summary by listing the run's jobs and their conclusions.
    const meta = await this.runMeta(handle);
    if (!meta) return [];
    const out: LogChunk[] = meta.jobs.map((j) => ({
      ts: j.completed_at ?? j.started_at ?? new Date().toISOString(),
      line: `[${j.conclusion ?? j.status}] ${j.name}`,
      step: j.name,
    }));
    return opts.tailLines ? out.slice(-opts.tailLines) : out;
  }

  async rollbackProduction(target: DeployTargetRef, toRef: string): Promise<DeployHandle> {
    return this.triggerDeploy(target, {
      ref: toRef,
      branch: this.cfgFrom(target).repoFullName.split('/')[1] ?? 'main',
      correlationId: `rollback-${toRef}-${Date.now()}`,
    });
  }

  /**
   * Record where a run lives so `getStatus` can address it. `triggerDeploy`
   * does this itself; this is for callers holding a run id from elsewhere.
   */
  static rememberRoute(
    externalRunId: string,
    repoFullName: string,
    kit: Promise<Octokit>,
    ctx: { cfg?: GhTargetConfig; refs?: { branch?: string; sha?: string } } = {},
  ): void {
    rememberRun(externalRunId, { repoFullName, kit, ...ctx });
  }

  // ─── helpers ────────────────────────────────────────────────────────────

  /**
   * Observe mode: wait for a push/pull_request-triggered run on the
   * given branch + workflow to appear. The agent has just pushed, so
   * the run should materialize within a handful of seconds; we poll
   * until it does or the deadline expires.
   */
  private async findRecentRunForBranch(
    kit: Octokit,
    owner: string,
    name: string,
    workflowFilename: string,
    branch: string,
    timeoutMs: number,
  ): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let delay = 2_000;
    while (Date.now() < deadline) {
      const r = await kit.actions.listWorkflowRuns({
        owner,
        repo: name,
        workflow_id: workflowFilename,
        branch,
        per_page: 5,
      });
      // Match any run kicked off within the timeout window so we don't
      // pick up yesterday's stale success.
      const fresh = r.data.workflow_runs.find(
        (run) =>
          run.head_branch === branch &&
          Date.now() - new Date(run.created_at).getTime() < timeoutMs * 2,
      );
      if (fresh) return fresh.id;
      await sleep(Math.min(delay, deadline - Date.now()));
      delay = Math.min(delay * 1.5, 8_000);
    }
    throw new Error(
      `observe: no workflow run for ${workflowFilename} on branch ${branch} within ${timeoutMs}ms (operator's CI may not be configured to fire on this branch)`,
    );
  }

  private async findRunByCorrelation(
    kit: Octokit,
    owner: string,
    name: string,
    workflowFilename: string,
    branch: string,
    correlationId: string,
    attempts = 10,
  ): Promise<number> {
    for (let i = 0; i < attempts; i++) {
      const r = await kit.actions.listWorkflowRuns({
        owner,
        repo: name,
        workflow_id: workflowFilename,
        branch,
        event: 'workflow_dispatch',
        per_page: 20,
      });
      // Heuristic: match the most recent run whose head_sha + branch align,
      // started within the last 90s. The user's workflow can also surface the
      // correlation id as a job name to make matching exact (recommended).
      const recent = r.data.workflow_runs.filter(
        (run) => Date.now() - new Date(run.created_at).getTime() < 90_000 && run.head_branch === branch,
      );
      for (const run of recent) {
        const jobs = await kit.actions.listJobsForWorkflowRun({ owner, repo: name, run_id: run.id });
        if (jobs.data.jobs.some((j) => (j.name ?? '').includes(correlationId))) return run.id;
      }
      if (recent[0]) return recent[0].id; // fall back to the most recent dispatch
      await sleep(3_000);
    }
    throw new Error('could not locate workflow run for correlation id');
  }

  private async statusByRunId(handle: DeployHandle): Promise<DeployStatus> {
    const meta = await this.runMeta(handle);
    if (!meta) return { kind: 'queued' };
    if (meta.status !== 'completed') {
      return { kind: 'in_progress', latestStep: meta.jobs[meta.jobs.length - 1]?.name };
    }
    const conclusion = meta.conclusion;
    const finishedAt = meta.finishedAt ?? new Date().toISOString();
    if (conclusion === 'success') {
      const url = await this.urlForRun(handle.externalRunId, meta);
      return { kind: 'success', url: url ?? '', finishedAt };
    }
    if (conclusion === 'cancelled' || conclusion === 'skipped') {
      return { kind: 'cancelled' };
    }
    return { kind: 'failed', reason: conclusion ?? 'unknown', finishedAt };
  }

  /**
   * The deployed URL for a finished run: the environment URL its deploy
   * job reported (`workflow_output`), or the configured pattern / fixed
   * URL filled in with the run's branch and head commit.
   */
  private async urlForRun(externalRunId: string, meta: RunMeta): Promise<string | undefined> {
    const route = handleRoutes.get(externalRunId);
    const cfg = route?.cfg;
    if (!route || !cfg) return undefined;
    if (cfg.urlResolution === 'workflow_output') {
      if (!meta.headSha) return undefined;
      const [owner, name] = route.repoFullName.split('/');
      try {
        return await deploymentUrlForSha(await route.kit, owner!, name!, meta.headSha);
      } catch (err) {
        this.warn(
          'could not read the deployment URL for the workflow run; the GitHub App needs Deployments: Read for workflow_output',
          { repoFullName: route.repoFullName, runId: externalRunId, err: (err as Error)?.message },
        );
        return undefined;
      }
    }
    return (
      staticUrl(cfg, {
        branch: route.refs?.branch ?? meta.headBranch ?? '',
        sha: meta.headSha ?? route.refs?.sha ?? '',
      }) ?? undefined
    );
  }

  private async runMeta(handle: DeployHandle): Promise<RunMeta | null> {
    // getStatus() only gets the handle; triggerDeploy() records where the
    // run lives (repo, token, target config) under its run id. Returns
    // null for a run this process didn't start or observe.
    const route = handleRoutes.get(handle.externalRunId);
    if (!route) return null;
    const kit = await route.kit;
    const [owner, name] = route.repoFullName.split('/');
    const r = await kit.actions.getWorkflowRun({ owner: owner!, repo: name!, run_id: Number(handle.externalRunId) });
    const jobs = await kit.actions.listJobsForWorkflowRun({ owner: owner!, repo: name!, run_id: Number(handle.externalRunId) });
    return {
      status: r.data.status ?? 'queued',
      conclusion: r.data.conclusion,
      finishedAt: r.data.updated_at,
      headSha: r.data.head_sha ?? undefined,
      headBranch: r.data.head_branch ?? undefined,
      jobs: jobs.data.jobs.map((j) => ({
        name: j.name,
        status: j.status,
        conclusion: j.conclusion,
        started_at: j.started_at,
        completed_at: j.completed_at,
      })),
    };
  }
}

interface RunMeta {
  status: string;
  conclusion: string | null;
  finishedAt?: string;
  headSha?: string;
  headBranch?: string;
  jobs: {
    name: string;
    status: string;
    conclusion: string | null;
    started_at: string | null;
    completed_at: string | null;
  }[];
}

interface RunRoute {
  repoFullName: string;
  kit: Promise<Octokit>;
  cfg?: GhTargetConfig;
  refs?: { branch?: string; sha?: string };
}

/** Bounded so a long-lived process (the API) doesn't grow it forever. */
const MAX_ROUTES = 500;
const handleRoutes = new Map<string, RunRoute>();

function rememberRun(externalRunId: string, route: RunRoute): void {
  handleRoutes.delete(externalRunId);
  handleRoutes.set(externalRunId, route);
  while (handleRoutes.size > MAX_ROUTES) {
    const oldest = handleRoutes.keys().next().value;
    if (oldest === undefined) break;
    handleRoutes.delete(oldest);
  }
}

/**
 * Installation-token permissions for a target: Actions (`read`, or
 * `write` to dispatch), plus Deployments read for `workflow_output`.
 */
export function actionsTokenPermissions(
  cfg: Pick<GhTargetConfig, 'urlResolution'>,
  actions: 'read' | 'write',
): Record<string, 'read' | 'write'> {
  return {
    actions,
    metadata: 'read',
    ...(cfg.urlResolution === 'workflow_output' ? { deployments: 'read' as const } : {}),
  };
}

function staticUrl(cfg: GhTargetConfig, refs: { branch: string; sha: string }): string | null {
  if (cfg.urlResolution === 'fixed') return cfg.urlFixed ?? null;
  if (cfg.urlResolution === 'pattern' && cfg.urlPattern)
    return renderUrlPattern(cfg.urlPattern, refs);
  return null;
}

/**
 * Dispatch the target's workflow on `opts.branch`. Always sends the
 * correlation id input; a workflow that doesn't declare it makes GitHub
 * reject the call (422 "Unexpected inputs provided"), and the dispatch
 * is then sent once more without it.
 */
async function dispatchWorkflowWith(
  kit: Octokit,
  cfg: GhTargetConfig,
  opts: DeployOpts,
): Promise<WorkflowDispatchResult> {
  const [owner, name] = cfg.repoFullName.split('/');
  const inputs = renderTemplate(cfg.inputsTemplate ?? {}, {
    ref: { branch: opts.branch, sha: opts.ref },
    correlationId: opts.correlationId,
  });
  const send = (withInputs: Record<string, string>) =>
    kit.actions.createWorkflowDispatch({
      owner: owner!,
      repo: name!,
      workflow_id: cfg.workflowFilename,
      ref: opts.branch,
      inputs: withInputs,
    });
  try {
    await send({ ...inputs, [CORRELATION_INPUT]: opts.correlationId });
    return { correlationInputSent: true };
  } catch (err) {
    if (!isUnexpectedCorrelationInput(err)) throw err;
    await send(inputs);
    return { correlationInputSent: false };
  }
}

function isUnexpectedCorrelationInput(err: unknown): boolean {
  const e = err as {
    status?: number;
    message?: string;
    response?: { data?: { message?: string } };
  };
  if (e?.status !== 422) return false;
  const msg = `${e.message ?? ''} ${e.response?.data?.message ?? ''}`;
  return /unexpected inputs/i.test(msg) && msg.includes(CORRELATION_INPUT);
}

/**
 * The environment URL of the newest successful GitHub deployment of
 * `sha`: what a job with `environment: { name, url }` records.
 */
async function deploymentUrlForSha(
  kit: Octokit,
  owner: string,
  repo: string,
  sha: string,
): Promise<string | undefined> {
  const deployments = await kit.repos.listDeployments({ owner, repo, sha, per_page: 10 });
  for (const d of deployments.data) {
    const statuses = await kit.repos.listDeploymentStatuses({
      owner,
      repo,
      deployment_id: d.id,
      per_page: 10,
    });
    const hit = statuses.data.find((st) => st.state === 'success' && st.environment_url);
    if (hit?.environment_url) return hit.environment_url;
  }
  return undefined;
}

function renderTemplate(tpl: Record<string, string>, vars: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tpl)) {
    out[k] = v.replace(/\$\{([^}]+)\}/g, (_, expr) => {
      const parts = expr.trim().split('.');
      let cur: any = vars;
      for (const p of parts) cur = cur?.[p];
      return cur == null ? '' : String(cur);
    });
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, Math.max(0, ms)));
}
