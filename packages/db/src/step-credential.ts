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
 * only). The API also checks that the step exists in the claimed org and
 * is still pending or running.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const STEP_CREDENTIAL_PREFIX = 'mcs1.';
export const STEP_CREDENTIAL_KEY_ENV = 'MERGECREW_STEP_CREDENTIAL_KEY';
/** Upper bound on a step's life; the API also requires the step to be pending / running. */
export const STEP_CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface StepCredentialClaims {
  stepId: string;
  organizationId: string;
  projectId: string;
  /** ms since epoch. */
  expiresAt: number;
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
        e: claims.expiresAt,
      }),
      'utf8',
    ),
  );
  return `${STEP_CREDENTIAL_PREFIX}${body}.${b64url(mac(key, body))}`;
}

/** Verify signature and expiry. Throws StepCredentialError. */
export function verifyStepCredential(
  token: string,
  key: Buffer,
  now: number = Date.now(),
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
    expiresAt: Number(parsed?.e),
  };
  if (
    !claims.stepId ||
    !claims.organizationId ||
    !claims.projectId ||
    !Number.isFinite(claims.expiresAt)
  ) {
    throw new StepCredentialError('malformed step credential');
  }
  if (claims.expiresAt <= now) throw new StepCredentialError('step credential expired');
  if (claims.expiresAt > now + STEP_CREDENTIAL_TTL_MS + 60_000) {
    throw new StepCredentialError('step credential expiry too far in the future');
  }
  return claims;
}

/**
 * Mint a credential for a dispatched step, or `undefined` when no key is
 * configured (local development without the split).
 */
export function mintStepCredential(
  args: { stepId: string; organizationId: string; projectId: string },
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): string | undefined {
  const key = stepCredentialKey(env);
  if (!key) return undefined;
  return signStepCredential({ ...args, expiresAt: now + STEP_CREDENTIAL_TTL_MS }, key);
}
