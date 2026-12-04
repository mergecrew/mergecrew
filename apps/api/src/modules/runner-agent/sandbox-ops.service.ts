import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Injectable, Logger, RequestTimeoutException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service.js';
import { QueueService } from '../../common/queue.service.js';
import { isValidSignedOp, signOp, type SignedOpEnvelope } from './ops-signing.js';
import { blockingOrTooMany, longPollScope } from './runner-agent.service.js';

/**
 * Per-step sandbox-op mediator (V2.ag / ADR-0009 step 2).
 *
 * The supervisor's HttpSandboxDriver (`packages/sandbox-driver`)
 * marshals every SandboxDriver method into a POST. This service
 * holds the supervisor's request open while the agent — long-polling
 * on the other end — picks the op off `runner-agent:sandbox-ops:<stepId>`,
 * executes it locally, and POSTs the result back to
 * `runner-agent:sandbox-results:<stepId>:<opId>`.
 *
 * Raw Redis lists — same rationale as the agent queue in #766
 * (long-poll BRPOP, no BullMQ active/completed bookkeeping). Every BRPOP
 * runs on a dedicated connection from `withBlockingConnection`: on the
 * shared connection the agent's result LPUSH would queue behind the
 * dispatch's own BRPOP and only land after it timed out.
 */

export function opsKey(stepId: string): string {
  return `runner-agent:sandbox-ops:${stepId}`;
}

export function resultKey(stepId: string, opId: string): string {
  return `runner-agent:sandbox-results:${stepId}:${opId}`;
}

/**
 * Hard server-side ceiling on how long a single op can take. Beyond
 * this we abandon the BRPOP and return a 504 to the supervisor so it
 * doesn't hang an HTTP connection forever. Step-level cancellation
 * still flows through the existing agent cancel path.
 */
const MAX_OP_WAIT_SEC = 15 * 60;

/** Marks an op as taken by the agent (set by `pollNextOp`). */
export function pickedKey(stepId: string, opId: string): string {
  return `runner-agent:sandbox-op-picked:${stepId}:${opId}`;
}

/**
 * How long the agent has to take an op off the list before dispatch
 * gives up (RUNNER_AGENT_OP_PICKUP_TIMEOUT_SEC, default 60). An agent
 * that is gone or never polls frees the supervisor's slot quickly.
 */
export function opPickupTimeoutSec(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.RUNNER_AGENT_OP_PICKUP_TIMEOUT_SEC);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 60;
}

/**
 * How long to wait for an op's result. `exec` waits its own timeout plus
 * a minute (10 minutes when it sets none); `start` 5 minutes (it may pull
 * an image); every other op 2 minutes. Never more than 15 minutes.
 * Mirrors HttpSandboxDriver's client-side timeouts.
 */
export function opWaitSec(op: string, args: unknown): number {
  if (op === 'exec') {
    const t = Number((args as { timeoutMs?: unknown } | null)?.timeoutMs);
    return Number.isFinite(t) && t > 0
      ? Math.min(MAX_OP_WAIT_SEC, Math.ceil(t / 1000) + 60)
      : 10 * 60;
  }
  if (op === 'start') return 5 * 60;
  return 2 * 60;
}

export interface OpEnvelope {
  opId: string;
  op: string;
  args: unknown;
  /** Signed payload + signature (see `ops-signing.ts`). */
  signed?: string;
  sig?: string;
}

/** Step statuses after which no more ops are dispatched. */
const TERMINAL_STEP_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export interface ResultEnvelope {
  ok: boolean;
  result?: unknown;
  error?: { message: string; kind?: string };
}

@Injectable()
export class SandboxOpsService {
  constructor(
    private readonly queues: QueueService,
    private readonly prisma: PrismaService,
  ) {}

  private readonly logger = new Logger(SandboxOpsService.name);

  /**
   * The supervisor proves, per step, that it is the one running the
   * step: it stores the sha256 of a random dispatch token on the step
   * row when the step starts and sends the token with every dispatch.
   * The shared internal bearer alone is not enough to dispatch ops.
   */
  async assertDispatchToken(stepId: string, presented: string | undefined): Promise<void> {
    if (!presented) throw new UnauthorizedException({ code: 'DISPATCH_TOKEN_REQUIRED' });
    const step = await this.prisma.withSystem((tx) =>
      tx.agentStep.findUnique({
        where: { id: stepId },
        select: { status: true, dispatchTokenHash: true, dispatchTokenExpiresAt: true },
      }),
    );
    const ok =
      !!step?.dispatchTokenHash &&
      !!step.dispatchTokenExpiresAt &&
      step.dispatchTokenExpiresAt.getTime() > Date.now() &&
      !TERMINAL_STEP_STATUSES.has(step.status) &&
      hashEquals(step.dispatchTokenHash, createHash('sha256').update(presented).digest('hex'));
    if (!ok) throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
  }

  /**
   * Supervisor-initiated dispatch. Enqueues the op, blocks on its
   * result list, returns whatever the agent posted back.
   *
   * Returning the agent's result envelope verbatim (vs. unwrapping
   * `result`/`error` here) keeps the HttpSandboxDriver code as the
   * single decoder of agent responses — symmetric error handling.
   */
  async dispatch(stepId: string, op: string, args: unknown): Promise<ResultEnvelope> {
    const opId = randomUUID();
    // Signed with the step's key; the agent refuses anything unsigned.
    const envelope: SignedOpEnvelope = signOp({ stepId, opId, op, args });

    // LPUSH onto the ops queue (RPUSH would also work; LPUSH+BRPOP is
    // the conventional FIFO pairing for ioredis).
    const serialized = JSON.stringify(envelope);
    const shared = this.queues.connectionHandle();
    await shared.lpush(opsKey(stepId), serialized);

    // Two phases: the agent must take the op within the pickup window,
    // then answer within the op's own budget (`opWaitSec`).
    const waitSec = opWaitSec(op, args);
    const pickupSec = Math.min(waitSec, opPickupTimeoutSec());
    const brpop = (sec: number) =>
      blockingOrTooMany(() =>
        this.queues.withBlockingConnection(`dispatch:${stepId}`, (redis) =>
          redis.brpop(resultKey(stepId, opId), sec),
        ),
      );
    let popped = await brpop(pickupSec);
    if (!popped) {
      const picked = await shared.get(pickedKey(stepId, opId));
      if (!picked) {
        // Withdraw it so a late agent doesn't run an op nobody waits for.
        await shared.lrem(opsKey(stepId), 1, serialized);
        throw new RequestTimeoutException({
          code: 'SANDBOX_OP_NOT_PICKED_UP',
          message: `no runner-agent took op ${op} on step ${stepId} within ${pickupSec}s`,
        });
      }
      if (waitSec > pickupSec) popped = await brpop(waitSec - pickupSec);
    }
    if (!popped) {
      throw new RequestTimeoutException({
        code: 'SANDBOX_OP_TIMEOUT',
        message: `agent did not return a result for op ${op} on step ${stepId} within ${waitSec}s`,
      });
    }
    const [, raw] = popped;
    try {
      return JSON.parse(raw) as ResultEnvelope;
    } catch {
      throw new Error(`malformed result envelope for op ${op} on step ${stepId}`);
    }
  }

  /**
   * Agent-initiated poll. Blocks up to `timeoutSec` (capped at 30s
   * for the same proxy-idle reason as the job-poll endpoint). Counts
   * against the org's long-poll limit, like the job poll.
   */
  async pollNextOp(
    organizationId: string,
    stepId: string,
    timeoutSec: number,
  ): Promise<OpEnvelope | null> {
    const wait = Math.min(30, Math.max(1, Number(timeoutSec) || 30));
    const popped = await blockingOrTooMany(() =>
      this.queues.withBlockingConnection(longPollScope(organizationId), (redis) =>
        redis.brpop(opsKey(stepId), wait),
      ),
    );
    if (!popped) return null;
    const [, raw] = popped;
    let parsed: OpEnvelope;
    try {
      parsed = JSON.parse(raw) as OpEnvelope;
    } catch {
      return null;
    }
    // Only ops this API signed reach the agent (the agent checks too).
    if (!isValidSignedOp(stepId, parsed)) {
      this.logger.warn(`dropped an unsigned or mis-signed sandbox op for step ${stepId}`);
      return null;
    }
    // Tell the waiting dispatch the agent has it (see `dispatch`).
    await this.queues
      .connectionHandle()
      .set(pickedKey(stepId, parsed.opId), '1', 'EX', MAX_OP_WAIT_SEC);
    return parsed;
  }

  /**
   * Agent-initiated result post. LPUSHes onto the (step, op)-keyed
   * result list, unblocking the supervisor's BRPOP in `dispatch`.
   *
   * The result list is single-use — once popped it's gone. Set a
   * short TTL so a supervisor crash + agent posting late doesn't
   * leak keys indefinitely.
   */
  async postResult(stepId: string, opId: string, envelope: ResultEnvelope): Promise<void> {
    const redis = this.queues.connectionHandle();
    const key = resultKey(stepId, opId);
    await redis.lpush(key, JSON.stringify(envelope));
    // 1h TTL — generous compared to the dispatcher's 15-min ceiling
    // but defends against stranded keys in failure modes the BRPOP
    // doesn't naturally clean up.
    await redis.expire(key, 60 * 60);
  }
}

function hashEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
