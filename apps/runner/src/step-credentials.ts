/**
 * Client for the API's step-scoped credential endpoints
 * (apps/api/src/modules/runner-credentials).
 *
 * The orchestrator puts a step credential in each step's job. With it the
 * runner asks the API for that step's decrypted tenant secrets and for
 * GitHub installation tokens scoped to the project's repository, so the
 * runner needs neither KMS_MASTER_KEY nor the GitHub App private key.
 *
 * A runner that has KMS_MASTER_KEY decrypts tenant secrets itself (see
 * `usesBrokeredSecrets`), and one that has the GitHub App private key
 * mints its own installation tokens: local development, and the trial
 * stack (docker-compose.full.yml), which has the KMS key but no GitHub
 * App and no step credentials.
 */
import type { InstallationTokenRequest } from '@mergecrew/adapters-vcs';

export interface StepSecrets {
  llmProviders: Record<string, string>;
  projectSecrets: Record<string, string>;
  githubActionsToken?: string;
}

export interface StepCredentialClient {
  /** The step's decrypted secrets; fetched once per client. */
  secrets(): Promise<StepSecrets>;
  mintInstallationToken(req: InstallationTokenRequest): Promise<string>;
  /**
   * Ask the API to start the project's GitHub Actions dev deploy
   * workflow on a changeset branch (the runner never holds Actions write).
   */
  dispatchDeployWorkflow(req: DeployDispatchRequest): Promise<{ correlationInputSent: boolean }>;
}

export interface DeployDispatchRequest {
  branch: string;
  /** Head commit (40 hex); omitted when unknown. */
  sha?: string;
  correlationId: string;
}

/** True when tenant secrets must come from the API (no KMS master key in this process). */
export function usesBrokeredSecrets(env: NodeJS.ProcessEnv = process.env): boolean {
  return !(env.KMS_MASTER_KEY ?? '').trim();
}

/** Base URL of the API for runner → API calls. Prefers the in-cluster address. */
export function credentialApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = (
    env.MERGECREW_INTERNAL_API_URL ??
    env.MERGECREW_API_BASE_URL ??
    env.API_BASE_URL ??
    ''
  ).trim();
  return url ? url.replace(/\/+$/, '') : null;
}

export function stepCredentialClient(opts: {
  baseUrl: string;
  stepId: string;
  credential: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): StepCredentialClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await doFetch(
      `${opts.baseUrl}/v1/runner/steps/${encodeURIComponent(opts.stepId)}/${path}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${opts.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      },
    );
    if (!res.ok) {
      let code = '';
      try {
        const j: any = await res.json();
        code = String(j?.code ?? j?.message?.code ?? j?.error ?? '');
      } catch {
        // no JSON body
      }
      throw new Error(
        `credential request ${path} failed: HTTP ${res.status}${code ? ` ${code}` : ''}`,
      );
    }
    return (await res.json()) as T;
  };
  let cached: Promise<StepSecrets> | undefined;
  return {
    secrets() {
      cached ??= call<StepSecrets>('credentials', {}).then((s) => ({
        llmProviders: s?.llmProviders ?? {},
        projectSecrets: s?.projectSecrets ?? {},
        githubActionsToken: s?.githubActionsToken,
      }));
      return cached;
    },
    async mintInstallationToken(req) {
      const r = await call<{ token?: string }>('installation-token', req);
      if (!r?.token) throw new Error('credential request installation-token returned no token');
      return r.token;
    },
    async dispatchDeployWorkflow(req) {
      const body: DeployDispatchRequest = { branch: req.branch, correlationId: req.correlationId };
      if (req.sha && /^[0-9a-f]{40}$/.test(req.sha)) body.sha = req.sha;
      const r = await call<{ correlationInputSent?: boolean }>('deploy-dispatch', body);
      return { correlationInputSent: r?.correlationInputSent !== false };
    },
  };
}

/** Build the client for a step, or undefined when the job carries no credential or no API URL is set. */
export function stepCredentialClientFor(
  stepId: string,
  credential: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): StepCredentialClient | undefined {
  const baseUrl = credentialApiBaseUrl(env);
  if (!credential || !baseUrl) return undefined;
  return stepCredentialClient({ baseUrl, stepId, credential });
}
