import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SandboxStartOpts } from '@mergecrew/sandbox-driver';

/**
 * The agent runs only sandbox ops the mergecrew API signed for the step
 * it claimed. The API hands over the step's key with the job on `/poll`
 * (the agent's own authenticated channel) and signs every op it
 * dispatches with it; anything else that shows up for the step is
 * refused, whoever put it there.
 *
 * Wire shape of a signed op (see apps/api/.../ops-signing.ts):
 *   { opId, op, args, signed: '<json payload>', sig: '<base64url hmac>' }
 * where payload = { v: 1, stepId, opId, op, args, iat }.
 * Only the fields inside `signed` are used.
 */

export interface SignedOpWire {
  opId?: string;
  op?: string;
  args?: unknown;
  signed?: string;
  sig?: string;
}

export interface VerifiedOp {
  opId: string;
  op: string;
  args: unknown;
}

/** Ops accepted without a signature: they only end the step loop. */
const UNSIGNED_OPS = new Set(['step-done']);

/** Oldest signed op the agent still runs, and the clock skew it allows. */
const MAX_OP_AGE_MS = 30 * 60_000;
const MAX_CLOCK_SKEW_MS = 2 * 60_000;

export class OpVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpVerificationError';
  }
}

export class OpVerifier {
  private readonly key: Buffer;
  private readonly seen = new Set<string>();

  constructor(
    private readonly stepId: string,
    opsKeyB64Url: string,
    private readonly now: () => number = Date.now,
  ) {
    this.key = Buffer.from(opsKeyB64Url, 'base64url');
    if (this.key.length < 32) throw new OpVerificationError('step ops key is missing or too short');
  }

  /** Returns the op to run, or throws `OpVerificationError`. */
  verify(wire: SignedOpWire): VerifiedOp {
    if (typeof wire.op === 'string' && UNSIGNED_OPS.has(wire.op) && wire.sig === undefined) {
      return { opId: String(wire.opId ?? ''), op: wire.op, args: {} };
    }
    if (typeof wire.signed !== 'string' || typeof wire.sig !== 'string') {
      throw new OpVerificationError('unsigned op');
    }
    const expected = createHmac('sha256', this.key).update(wire.signed).digest();
    const presented = Buffer.from(wire.sig, 'base64url');
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      throw new OpVerificationError('bad op signature');
    }
    let payload: {
      v?: unknown;
      stepId?: unknown;
      opId?: unknown;
      op?: unknown;
      args?: unknown;
      iat?: unknown;
    };
    try {
      payload = JSON.parse(wire.signed);
    } catch {
      throw new OpVerificationError('malformed signed payload');
    }
    if (payload.v !== 1) throw new OpVerificationError('unsupported op version');
    if (payload.stepId !== this.stepId) throw new OpVerificationError('op is for another step');
    if (typeof payload.opId !== 'string' || !payload.opId) {
      throw new OpVerificationError('op has no id');
    }
    if (typeof payload.op !== 'string') throw new OpVerificationError('op has no name');
    const iat = typeof payload.iat === 'number' ? payload.iat : NaN;
    const now = this.now();
    if (!(iat <= now + MAX_CLOCK_SKEW_MS && iat >= now - MAX_OP_AGE_MS)) {
      throw new OpVerificationError('op is expired or from the future');
    }
    if (this.seen.has(payload.opId)) throw new OpVerificationError('op already ran');
    this.seen.add(payload.opId);
    return { opId: payload.opId, op: payload.op, args: payload.args };
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Keeps only the `start` options a remote sandbox may set. The agent
 * never mounts a host path it was sent: the workspace is always the
 * agent's own directory, and cache mounts (host bind mounts) are
 * dropped.
 */
export function sanitizeStartOpts(raw: unknown, agentWorkspace: string): SandboxStartOpts {
  const opts = (raw ?? {}) as Partial<SandboxStartOpts>;
  for (const field of ['runId', 'projectId', 'organizationId'] as const) {
    const v = opts[field];
    if (typeof v !== 'string' || !SAFE_ID.test(v)) {
      throw new OpVerificationError(`start: invalid ${field}`);
    }
  }
  if (opts.image !== undefined && typeof opts.image !== 'string') {
    throw new OpVerificationError('start: invalid image');
  }
  const out: SandboxStartOpts = {
    runId: opts.runId!,
    projectId: opts.projectId!,
    organizationId: opts.organizationId!,
    workspacePath: agentWorkspace,
  };
  if (opts.image) out.image = opts.image;
  if (opts.resources && typeof opts.resources === 'object') {
    const r = opts.resources;
    out.resources = {
      ...(typeof r.cpu === 'number' ? { cpu: r.cpu } : {}),
      ...(typeof r.memoryMb === 'number' ? { memoryMb: r.memoryMb } : {}),
      ...(typeof r.pids === 'number' ? { pids: r.pids } : {}),
      ...(typeof r.timeoutMs === 'number' ? { timeoutMs: r.timeoutMs } : {}),
    };
  }
  if (Array.isArray(opts.egressAllowlist)) {
    out.egressAllowlist = opts.egressAllowlist.filter((h): h is string => typeof h === 'string');
  } else if (opts.egressAllowlist === null) {
    out.egressAllowlist = null;
  }
  return out;
}

/** True when `runId` is safe to use as a directory name. */
export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID.test(id);
}
