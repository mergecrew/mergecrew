import { createHash, randomBytes } from 'node:crypto';
import {
  StepSupersededError,
  updateStepIfCurrent,
  withSystem,
  withTenant,
  type StepDispatch,
} from '@mergecrew/db';

/**
 * Per-step runner-agent credentials (V2.ag / ADR-0004). Used by both the
 * Fargate-BYO launcher (#786) and the GitHub-Actions launcher (#772):
 * each launches a transient agent (ECS task or GHA runner) for exactly
 * one step.
 *
 * What the launched agent receives is a one-time exchange code
 * (`mcx_<orgSlug>_<32 base32 chars>`), not a token. The agent trades it
 * once at `POST /v1/runner-agent/exchange` for its bearer token, so the
 * code is worthless after the agent starts even if it shows up in a
 * workflow log or task definition.
 *
 * The resulting token:
 *   - acts only on `boundStepId` (job poll, sandbox ops);
 *   - expires at `expiresAt` (step budget plus a small margin);
 *   - stops working as soon as the step reaches a terminal state, and is
 *     revoked by the supervisor when the step ends (`revokeStepAgent`).
 *
 * The deployment stores only sha256 hashes of the code and the token.
 */

export const EXCHANGE_CODE_PREFIX = 'mcx_';
const EXCHANGE_CODE_LENGTH = 32;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Longest a step on a bring-your-own runner may run (supervisor side).
 * The per-step token lives this long plus `STEP_TOKEN_MARGIN_MS`.
 */
export function remoteStepMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.RUNNER_REMOTE_STEP_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : 60 * 60_000;
}

const STEP_TOKEN_MARGIN_MS = 5 * 60_000;

/**
 * How long the launched agent has to redeem its code. GitHub can queue a
 * workflow run and ECS can take a while to pull and start a task.
 */
export function exchangeCodeTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.RUNNER_AGENT_EXCHANGE_CODE_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 15 * 60_000;
}

export interface MintArgs {
  organizationId: string;
  organizationSlug: string;
  /** The only step the minted token may act on. */
  stepId: string;
  /** Display name prefix — e.g. 'fargate' or 'github-actions'. */
  source: string;
  /** Override for tests. */
  now?: Date;
}

export interface MintedAgent {
  /**
   * One-time exchange code to hand to the launched agent. Plaintext;
   * show once, never log.
   */
  code: string;
  /** RunnerAgent row id. Pass to `revokeStepAgent` when the step ends. */
  agentId: string;
  expiresAt: Date;
}

function randomBase32(length: number): string {
  const buf = randomBytes(length);
  return Array.from(buf, (b) => BASE32[b & 0x1f]!).join('');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function mintEphemeralAgent(args: MintArgs): Promise<MintedAgent> {
  const now = args.now ?? new Date();
  const code = `${EXCHANGE_CODE_PREFIX}${args.organizationSlug}_${randomBase32(EXCHANGE_CODE_LENGTH)}`;
  const expiresAt = new Date(now.getTime() + remoteStepMaxMs() + STEP_TOKEN_MARGIN_MS);
  // No usable token exists until the agent redeems the code: the row
  // starts with the hash of a random value nobody holds.
  const placeholderHash = sha256(randomBytes(32).toString('hex'));

  const row = await withSystem((tx) =>
    tx.runnerAgent.create({
      data: {
        organizationId: args.organizationId,
        name: `${args.source}-step-${args.stepId}`,
        tokenHash: placeholderHash,
        prefix: `${EXCHANGE_CODE_PREFIX}${args.organizationSlug}_`,
        boundStepId: args.stepId,
        expiresAt,
        exchangeCodeHash: sha256(code),
        exchangeCodeExpiresAt: new Date(now.getTime() + exchangeCodeTtlMs()),
      },
    }),
  );
  return { code, agentId: row.id, expiresAt };
}

/**
 * Revoke a per-step agent once its step has ended. Idempotent; also
 * clears an unredeemed exchange code.
 */
export async function revokeStepAgent(agentId: string, now: Date = new Date()): Promise<void> {
  await withSystem((tx) =>
    tx.runnerAgent.updateMany({
      where: { id: agentId, revokedAt: null },
      data: { revokedAt: now, exchangeCodeHash: null, exchangeCodeExpiresAt: null },
    }),
  );
}

/**
 * Per-step dispatch token for sandbox ops on a bring-your-own runner.
 * The API dispatches an op for a step only when the caller presents the
 * token whose sha256 is on the step row, besides the shared internal
 * bearer. Lives as long as a per-step agent token; cleared when the step
 * ends (`clearDispatchToken`). Both only touch the step while `dispatch`
 * is its current dispatch: a runner whose step was dispatched again
 * can't replace or clear the new dispatch's token.
 */
export async function registerDispatchToken(
  organizationId: string,
  dispatch: StepDispatch,
  now: Date = new Date(),
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const current = await withTenant(organizationId, (tx) =>
    updateStepIfCurrent(tx, dispatch, {
      dispatchTokenHash: sha256(token),
      dispatchTokenExpiresAt: new Date(now.getTime() + remoteStepMaxMs() + STEP_TOKEN_MARGIN_MS),
    }),
  );
  if (!current) throw new StepSupersededError(dispatch.stepId, dispatch.generation);
  return token;
}

export async function clearDispatchToken(
  organizationId: string,
  dispatch: StepDispatch,
): Promise<void> {
  await withTenant(organizationId, (tx) =>
    updateStepIfCurrent(tx, dispatch, { dispatchTokenHash: null, dispatchTokenExpiresAt: null }),
  );
}
