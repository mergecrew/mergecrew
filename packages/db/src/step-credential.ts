/**
 * Step credentials: short-lived, step-scoped bearer tokens for the runner.
 *
 * The orchestrator mints one per step dispatch (into the supervisor's
 * BullMQ job, never the BYO agent's claim). The runner presents it to the
 * API to:
 *   - get the tenant secrets that step needs, decrypted by the API
 *     (LLM provider keys, the project's tracker / error-tracker tokens,
 *     the GitHub Actions runner token);
 *   - get GitHub installation tokens scoped to the project's connected
 *     repository;
 *   - drive sandbox ops on a bring-your-own runner agent.
 * The runner itself therefore holds no KMS master key, no GitHub App
 * private key and no deployment-wide internal token.
 *
 * Format: `mcs1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`, keyed
 * by MERGECREW_STEP_CREDENTIAL_KEY (32+ characters, orchestrator + API
 * only).
 *
 * A credential stops working at the first of:
 *   - its expiry: the step's own max lifetime plus a margin, counted from
 *     dispatch (`stepCredentialTtlMs`);
 *   - its step leaving `pending` / `running`, or its run finishing (the
 *     API reads both on every call);
 *   - a newer dispatch of the same step: each dispatch bumps the step's
 *     `credential_generation` and signs the new value into the claims, and
 *     the API only accepts the current generation (`issueStepCredential`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Tx } from './client.js';

export const STEP_CREDENTIAL_PREFIX = 'mcs1.';
export const STEP_CREDENTIAL_KEY_ENV = 'MERGECREW_STEP_CREDENTIAL_KEY';

/** Default max lifetime of a step on the built-in runner: its sandbox's lifetime bound. */
export const DEFAULT_LOCAL_STEP_MAX_MS = 6 * 60 * 60 * 1000;
/** Default max lifetime of a step on a bring-your-own runner (RUNNER_REMOTE_STEP_MAX_MS). */
export const DEFAULT_REMOTE_STEP_MAX_MS = 60 * 60 * 1000;
/** Added to the step's max lifetime: queueing before the step starts, clock skew. */
export const STEP_CREDENTIAL_MARGIN_MS = 30 * 60 * 1000;
/** No credential lives longer than this, whatever the step settings say. */
export const STEP_CREDENTIAL_MAX_TTL_MS = 12 * 60 * 60 * 1000;

export interface StepCredentialClaims {
  stepId: string;
  organizationId: string;
  projectId: string;
  /** The step's `credential_generation` when this credential was issued. */
  generation: number;
  /** ms since epoch. */
  expiresAt: number;
}

/** `90m` / `2h` / `3600` (seconds), the format of RUNNER_SANDBOX_MAX_LIFETIME. */
function durationMs(raw: string | undefined): number | null {
  const m = (raw ?? '').trim().match(/^(\d+(?:\.\d+)?)(s|m|h)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] === 'h' ? 3_600_000 : m[2] === 'm' ? 60_000 : 1000;
  const ms = Math.round(n * unit);
  return ms > 0 ? ms : null;
}

/**
 * The longest a step may run: RUNNER_SANDBOX_MAX_LIFETIME (default 6h; the
 * sandbox stops after it) on the built-in runner, RUNNER_REMOTE_STEP_MAX_MS
 * (default 1h; the supervisor aborts the step after it) on a
 * bring-your-own runner.
 */
export function stepMaxLifetimeMs(
  executor: 'local' | 'remote',
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (executor === 'remote') {
    const n = Number(env.RUNNER_REMOTE_STEP_MAX_MS);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_REMOTE_STEP_MAX_MS;
  }
  return durationMs(env.RUNNER_SANDBOX_MAX_LIFETIME) ?? DEFAULT_LOCAL_STEP_MAX_MS;
}

/** How long a credential for a step on this executor stays valid after it is issued. */
export function stepCredentialTtlMs(
  executor: 'local' | 'remote',
  env: NodeJS.ProcessEnv = process.env,
): number {
  return Math.min(
    stepMaxLifetimeMs(executor, env) + STEP_CREDENTIAL_MARGIN_MS,
    STEP_CREDENTIAL_MAX_TTL_MS,
  );
}

/** The longest TTL any credential issued under these settings may have (the API's bound). */
export function maxStepCredentialTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(stepCredentialTtlMs('local', env), stepCredentialTtlMs('remote', env));
}

export class StepCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepCredentialError';
  }
}

/** The signing key from the environment, or null when unset. Throws when set but too short. */
export function stepCredentialKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env[STEP_CREDENTIAL_KEY_ENV]?.trim();
  if (!raw) return null;
  if (raw.length < 32)
    throw new StepCredentialError(`${STEP_CREDENTIAL_KEY_ENV} must be at least 32 characters`);
  return Buffer.from(raw, 'utf8');
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function mac(key: Buffer, body: string): Buffer {
  return createHmac('sha256', key).update(`${STEP_CREDENTIAL_PREFIX}${body}`).digest();
}

export function signStepCredential(claims: StepCredentialClaims, key: Buffer): string {
  const body = b64url(
    Buffer.from(
      JSON.stringify({
        s: claims.stepId,
        o: claims.organizationId,
        p: claims.projectId,
        g: claims.generation,
        e: claims.expiresAt,
      }),
      'utf8',
    ),
  );
  return `${STEP_CREDENTIAL_PREFIX}${body}.${b64url(mac(key, body))}`;
}

/**
 * Verify signature and expiry. `maxTtlMs` bounds how far in the future the
 * expiry may be (default: `maxStepCredentialTtlMs()` from the environment).
 * Throws StepCredentialError. The caller still has to check the step's
 * status and generation.
 */
export function verifyStepCredential(
  token: string,
  key: Buffer,
  now: number = Date.now(),
  maxTtlMs: number = maxStepCredentialTtlMs(),
): StepCredentialClaims {
  if (!token.startsWith(STEP_CREDENTIAL_PREFIX))
    throw new StepCredentialError('not a step credential');
  const rest = token.slice(STEP_CREDENTIAL_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot !== rest.lastIndexOf('.'))
    throw new StepCredentialError('malformed step credential');
  const body = rest.slice(0, dot);
  const sig = Buffer.from(rest.slice(dot + 1), 'base64url');
  const expected = mac(key, body);
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) {
    throw new StepCredentialError('bad step credential signature');
  }
  let parsed: any;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new StepCredentialError('malformed step credential');
  }
  const claims: StepCredentialClaims = {
    stepId: String(parsed?.s ?? ''),
    organizationId: String(parsed?.o ?? ''),
    projectId: String(parsed?.p ?? ''),
    generation: typeof parsed?.g === 'number' ? parsed.g : NaN,
    expiresAt: Number(parsed?.e),
  };
  if (
    !claims.stepId ||
    !claims.organizationId ||
    !claims.projectId ||
    !Number.isSafeInteger(claims.generation) ||
    claims.generation < 1 ||
    !Number.isFinite(claims.expiresAt)
  ) {
    throw new StepCredentialError('malformed step credential');
  }
  if (claims.expiresAt <= now) throw new StepCredentialError('step credential expired');
  if (claims.expiresAt > now + maxTtlMs + 60_000) {
    throw new StepCredentialError('step credential expiry too far in the future');
  }
  return claims;
}

/**
 * Sign a credential for one dispatch of a step, or `undefined` when no key
 * is configured (local development without the split). `generation` is
 * the step's `credential_generation` for this dispatch.
 */
export function mintStepCredential(
  args: {
    stepId: string;
    organizationId: string;
    projectId: string;
    generation: number;
    executor: 'local' | 'remote';
  },
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): string | undefined {
  const key = stepCredentialKey(env);
  if (!key) return undefined;
  const { executor, ...claims } = args;
  return signStepCredential(
    { ...claims, expiresAt: now + stepCredentialTtlMs(executor, env) },
    key,
  );
}

/**
 * Start a new dispatch of a step: bump the step's `credential_generation`,
 * which makes every credential issued for an earlier dispatch unusable
 * and every write an earlier dispatch's runner makes about the step a
 * no-op (step-dispatch.ts), and sign the new generation. Call inside
 * `withTenant(organizationId, …)`. Put both values on the runner job.
 * `stepCredential` is `undefined` when no key is configured (the
 * generation is bumped anyway).
 */
export async function issueStepDispatch(
  tx: Pick<Tx, 'agentStep'>,
  args: {
    stepId: string;
    organizationId: string;
    projectId: string;
    executor: 'local' | 'remote';
  },
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): Promise<{ stepCredential: string | undefined; credentialGeneration: number }> {
  const row = await tx.agentStep.update({
    where: { id: args.stepId },
    data: { credentialGeneration: { increment: 1 } },
    select: { credentialGeneration: true },
  });
  return {
    stepCredential: mintStepCredential({ ...args, generation: row.credentialGeneration }, env, now),
    credentialGeneration: row.credentialGeneration,
  };
}

/** `issueStepDispatch`, returning the credential only. */
export async function issueStepCredential(
  tx: Pick<Tx, 'agentStep'>,
  args: {
    stepId: string;
    organizationId: string;
    projectId: string;
    executor: 'local' | 'remote';
  },
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): Promise<string | undefined> {
  return (await issueStepDispatch(tx, args, env, now)).stepCredential;
}
