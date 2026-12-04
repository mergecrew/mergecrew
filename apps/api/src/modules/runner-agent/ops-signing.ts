import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { jwtSecret } from '../../common/secrets.js';

/**
 * Signatures on sandbox ops handed to a runner-agent.
 *
 * The API signs every op it dispatches with a per-step key, and the
 * agent receives that key over its own authenticated `/poll` when it
 * claims the step. The agent runs only ops whose signature checks out,
 * so an op that reaches the step's Redis list without going through the
 * API's dispatch (which needs the supervisor's per-step dispatch token)
 * is refused by the agent, and dropped by the API before it gets there.
 *
 * The per-step key is HMAC(root, stepId). The root is
 * RUNNER_AGENT_OPS_SIGNING_KEY when set, otherwise derived (HKDF) from
 * JWT_SECRET, which every production API already has. Only the API holds
 * the root.
 */

const ROOT_INFO = 'mergecrew runner-agent sandbox ops v1';
export const SIGNED_OP_VERSION = 1;

/** Ops the agent accepts without a signature: they only end its loop. */
export const UNSIGNED_OPS: ReadonlySet<string> = new Set(['step-done']);

export interface SignedOpPayload {
  v: number;
  stepId: string;
  opId: string;
  op: string;
  args: unknown;
  /** Issued-at, epoch ms. */
  iat: number;
}

/** What goes on the step's ops list and back to the agent. */
export interface SignedOpEnvelope {
  opId: string;
  op: string;
  args: unknown;
  /** The exact JSON string the signature covers (a `SignedOpPayload`). */
  signed: string;
  /** base64url HMAC-SHA256 of `signed` under the step key. */
  sig: string;
}

let cachedRoot: { source: string; key: Buffer } | undefined;

function signingRoot(env: NodeJS.ProcessEnv = process.env): Buffer {
  const explicit = (env.RUNNER_AGENT_OPS_SIGNING_KEY ?? '').trim();
  const source = explicit || `jwt:${jwtSecret(env)}`;
  if (cachedRoot?.source === source) return cachedRoot.key;
  const key = explicit
    ? createHash('sha256').update(explicit).digest()
    : Buffer.from(hkdfSync('sha256', jwtSecret(env), Buffer.alloc(0), ROOT_INFO, 32));
  cachedRoot = { source, key };
  return key;
}

/** Per-step key. Given to the agent that claims the step. */
export function stepOpsKey(stepId: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  return createHmac('sha256', signingRoot(env)).update(`step:${stepId}`).digest();
}

export function signOp(
  input: { stepId: string; opId: string; op: string; args: unknown },
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): SignedOpEnvelope {
  const payload: SignedOpPayload = { v: SIGNED_OP_VERSION, ...input, iat: now };
  const signed = JSON.stringify(payload);
  const sig = createHmac('sha256', stepOpsKey(input.stepId, env))
    .update(signed)
    .digest('base64url');
  return { opId: input.opId, op: input.op, args: input.args, signed, sig };
}

/**
 * True when `env` carries a valid signature for `stepId`. Unsigned
 * `step-done` sentinels pass. Used by the API to drop anything on a
 * step's ops list that it didn't put there.
 */
export function isValidSignedOp(
  stepId: string,
  envelope: Partial<SignedOpEnvelope> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!envelope || typeof envelope.op !== 'string') return false;
  if (UNSIGNED_OPS.has(envelope.op) && envelope.sig === undefined) return true;
  if (typeof envelope.signed !== 'string' || typeof envelope.sig !== 'string') return false;
  const expected = createHmac('sha256', stepOpsKey(stepId, env)).update(envelope.signed).digest();
  const presented = Buffer.from(envelope.sig, 'base64url');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return false;
  try {
    const payload = JSON.parse(envelope.signed) as SignedOpPayload;
    return (
      payload.stepId === stepId && payload.opId === envelope.opId && payload.op === envelope.op
    );
  } catch {
    return false;
  }
}

/** Test hook: forget the cached root after changing env. */
export function resetOpsSigningCache(): void {
  cachedRoot = undefined;
}
