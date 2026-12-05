/**
 * Dev-deploy plumbing for the runner: which deploy adapter a step gets
 * for the project's dev target, and how a triggered deploy is followed
 * until its `Deploy` row can record a final status and URL.
 *
 * Every reason a target doesn't get an adapter is logged, so "the dev
 * deploy never happened" always has a runner log line behind it.
 */
import {
  AwsDirectProvider,
  ExternalCiProvider,
  NetlifyProvider,
  RenderProvider,
  VercelProvider,
  createBoundGitHubActionsProvider,
  type DeployHandle,
  type DeployProvider,
  type DeployStatus,
} from '@mergecrew/adapters-deploy';
import { usesOperatorDeployCredentials } from '@mergecrew/domain';
import type { StepCredentialClient } from './step-credentials.js';

export interface DeployLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface DevDeployTarget {
  id: string;
  adapterId: string;
  config: unknown;
}

export interface SelectDevDeployOpts {
  /** The project's enabled dev target, or null. */
  target: DevDeployTarget | null;
  /** Operator-trusted org (may use adapters that run on operator credentials). */
  trusted: boolean;
  /** GitHub App credentials when this runner holds the private key. */
  ghCreds: { appId: string; privateKey: string } | null;
  /** Step credential exchange with the API, when the runner has no App key. */
  credentialClient?: StepCredentialClient;
  /** The project's connected repository. */
  connectedRepo: { installationId: string; repoFullName: string } | null;
  isInstallationBound: (installationId: string) => Promise<boolean>;
  authorizeInstallation: (installationId: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  logger: DeployLogger;
}

/**
 * The deploy adapter for the project's dev target, or undefined (with a
 * warning saying why) when runs can't deploy through it.
 */
export async function selectDevDeployProvider(
  opts: SelectDevDeployOpts,
): Promise<DeployProvider | undefined> {
  const { target: dt, logger } = opts;
  const env = opts.env ?? process.env;
  if (!dt) return undefined;
  const skip = (reason: string, extra: Record<string, unknown> = {}): undefined => {
    logger.warn(
      { deployTargetId: dt.id, adapterId: dt.adapterId, ...extra },
      `dev deploy disabled: ${reason}`,
    );
    return undefined;
  };

  if (usesOperatorDeployCredentials(dt.adapterId) && !opts.trusted) {
    // vercel / netlify / render / aws-direct run with the operator's own
    // credentials from env; a tenant's config must never steer those at
    // a target of its choosing. Only trusted (operator) orgs get them.
    return skip('the adapter uses operator credentials and this org is not trusted');
  }

  switch (dt.adapterId) {
    case 'external-ci':
      // No vendor token / API call — adapter is a passthrough that returns
      // the configured URL. Always selectable; needs no env (#467).
      return new ExternalCiProvider();
    case 'github-actions':
      return githubActionsProvider(opts, dt, skip);
    case 'vercel':
      if (!env.VERCEL_TOKEN) return skip('VERCEL_TOKEN is not set on the runner');
      return new VercelProvider({ token: env.VERCEL_TOKEN });
    case 'netlify':
      if (!env.NETLIFY_TOKEN) return skip('NETLIFY_TOKEN is not set on the runner');
      return new NetlifyProvider({ token: env.NETLIFY_TOKEN });
    case 'render':
      if (!env.RENDER_TOKEN) return skip('RENDER_TOKEN is not set on the runner');
      return new RenderProvider({ token: env.RENDER_TOKEN });
    case 'aws-direct':
      // Static keys are optional — when absent the SDK uses the default
      // credential chain (env vars, IMDS, shared config). Operators with
      // role-based deploys pre-assume the role and pass the temporary
      // credentials in via the AWS_* env vars; this adapter doesn't manage
      // STS itself.
      return new AwsDirectProvider({
        region: env.AWS_REGION,
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        sessionToken: env.AWS_SESSION_TOKEN,
      });
    default:
      // Fly.io, Railway (saved before #1071) or anything unknown.
      return skip('runs do not support this adapter; pick another one in project settings');
  }
}

async function githubActionsProvider(
  opts: SelectDevDeployOpts,
  dt: DevDeployTarget,
  skip: (reason: string, extra?: Record<string, unknown>) => undefined,
): Promise<DeployProvider | undefined> {
  const { logger } = opts;
  const cfg = (dt.config ?? {}) as { installationId?: unknown; repoFullName?: unknown };
  const installationId = String(cfg.installationId ?? '');
  // The deploy target carries its own installationId; same binding rule
  // as every other installation-token mint.
  if (!(await opts.isInstallationBound(installationId))) {
    return skip('the GitHub installation is not bound to this org');
  }
  const onWarning = (message: string, meta?: Record<string, unknown>) =>
    logger.warn({ deployTargetId: dt.id, ...(meta ?? {}) }, `github-actions deploy: ${message}`);
  if (opts.ghCreds) {
    return createBoundGitHubActionsProvider({
      ...opts.ghCreds,
      authorizeInstallation: opts.authorizeInstallation,
      onWarning,
    });
  }
  const client = opts.credentialClient;
  if (!client) {
    return skip('this runner has neither the GitHub App key nor a step credential');
  }
  // Without the App key, tokens come from the API's step credential
  // exchange, which only covers the project's connected repository.
  const repo = opts.connectedRepo;
  const sameRepo =
    !!repo &&
    repo.installationId === installationId &&
    repo.repoFullName.toLowerCase() === String(cfg.repoFullName ?? '').toLowerCase();
  if (!sameRepo) {
    return skip(
      'the workflow is in another repository than the connected one; only the connected repository can be deployed when the runner has no GitHub App key',
    );
  }
  return createBoundGitHubActionsProvider({
    appId: (opts.env ?? process.env).GITHUB_APP_ID?.trim() || 'api-minted',
    privateKey: '',
    authorizeInstallation: opts.authorizeInstallation,
    mintInstallationToken: (req) => client.mintInstallationToken(req),
    dispatchWorkflow: (req) =>
      client.dispatchDeployWorkflow({
        branch: req.branch,
        sha: req.sha,
        correlationId: req.correlationId,
      }),
    onWarning,
  });
}

/** How long a step follows its dev deploys before moving on (ms). */
export function devDeployWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.MERGECREW_DEV_DEPLOY_WAIT_MS ?? '').trim();
  if (!raw) return 10 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10 * 60_000;
}

function isTerminal(s: DeployStatus): boolean {
  return s.kind === 'success' || s.kind === 'failed' || s.kind === 'cancelled';
}

/**
 * Poll a deploy until it finishes or `timeoutMs` passes; returns the
 * last status seen. Always checks at least once, so an adapter that
 * finishes immediately (external CI) resolves even with no wait.
 */
export async function followDeploy(
  deploy: Pick<DeployProvider, 'getStatus'>,
  handle: DeployHandle,
  opts: {
    timeoutMs: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    onError?: (err: unknown) => void;
  },
): Promise<DeployStatus> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + opts.timeoutMs;
  let delay = opts.pollMs ?? 5_000;
  let last: DeployStatus = { kind: 'queued' };
  for (;;) {
    try {
      last = await deploy.getStatus(handle);
    } catch (err) {
      opts.onError?.(err);
    }
    if (isTerminal(last)) return last;
    const left = deadline - now();
    if (left <= 0) return last;
    await sleep(Math.min(delay, left));
    delay = Math.min(delay * 1.5, 30_000);
  }
}

/** `Deploy` row fields for a status; keeps `fallbackUrl` when the adapter reports none. */
export function deployRowUpdate(
  status: DeployStatus,
  fallbackUrl: string | null,
  at: Date = new Date(),
): { status: string; url: string | null; finishedAt?: Date } {
  switch (status.kind) {
    case 'success':
      return {
        status: 'success',
        url: status.url || fallbackUrl,
        finishedAt: new Date(status.finishedAt),
      };
    case 'failed':
      return {
        status: 'failed',
        url: status.url || fallbackUrl,
        finishedAt: new Date(status.finishedAt),
      };
    case 'cancelled':
      return { status: 'cancelled', url: fallbackUrl, finishedAt: at };
    default:
      return { status: status.kind, url: fallbackUrl };
  }
}
