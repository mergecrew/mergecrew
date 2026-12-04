import { createHash, randomBytes } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { BlockingRedisPoolExhaustedError } from '../../common/blocking-redis-pool.js';
import { PrismaService } from '../../common/prisma.service.js';
import { QueueService } from '../../common/queue.service.js';
import { stepOpsKey } from './ops-signing.js';
import { TenantContextService } from '../../common/tenant-context.service.js';

/**
 * Per-org agent queue key in Redis (V2.af / #766, ADR-0005). Raw list,
 * not a BullMQ queue — long-poll BRPOP is the consumer pattern and we
 * intentionally skip BullMQ's active/completed bookkeeping on this
 * path because the agent has its own heartbeat + outcome reply.
 *
 * KEEP IN SYNC WITH `apps/orchestrator/src/orchestrator.ts`.
 */
export function agentQueueKey(organizationId: string): string {
  return `runner-agent:queue:${organizationId}`;
}

/**
 * Runner-agent enrollment (V2.af / #765 / ADR-0004).
 *
 * Token shape:   mca_<orgSlug>_<26 base32 chars>
 * Storage:       only the sha256(token) hex is persisted.
 * Lifecycle:     created via the org-scoped admin endpoint; one-shot reveal;
 *                revoked via the admin endpoint (sets revokedAt).
 * Auth:          the runner-agent's public endpoints (e.g. /hello) match the
 *                Bearer header by hashing and looking up by tokenHash.
 */
export const RUNNER_AGENT_TOKEN_PREFIX = 'mca_';
export const RUNNER_AGENT_TOKEN_SECRET_LENGTH = 26;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** How often a per-step agent's poll re-checks for its step's claim. */
const BOUND_CLAIM_POLL_MS = 1_000;

export interface IssuedRunnerAgent {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  /** Plaintext token. Returned ONCE on creation; never again. */
  token: string;
}

export interface RunnerAgentSummary {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  agentVersion: string | null;
}

export interface AgentIdentity {
  agentId: string;
  organizationId: string;
  organizationSlug: string;
  agentName: string;
  /**
   * Set for per-step agents (GitHub Actions, Fargate BYO): the one step
   * this token may act on. Null for admin-enrolled agents, which act on
   * the steps they claim through `/poll`.
   */
  boundStepId: string | null;
}

/** Prefix of the one-time code a per-step agent exchanges for its token. */
export const RUNNER_AGENT_EXCHANGE_CODE_PREFIX = 'mcx_';

/** Step statuses after which a per-step token stops working. */
const TERMINAL_STEP_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/**
 * Which agent claimed a step through `/poll`. Only that agent may then
 * poll or answer the step's sandbox ops. Kept for the longest a remote
 * step may run (`RUNNER_REMOTE_STEP_MAX_MS`) plus a margin.
 */
export function stepClaimKey(stepId: string): string {
  return `runner-agent:claim:${stepId}`;
}

export function stepClaimTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.RUNNER_REMOTE_STEP_MAX_MS);
  const stepMs = Number.isFinite(n) && n > 0 ? n : 60 * 60_000;
  return Math.ceil(stepMs / 1000) + 5 * 60;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Generates a 26-char base32 secret (~130 bits of entropy). Uses
 * `randomBytes` for cryptographic randomness; the loop just maps each
 * byte mod 32 into the base32 alphabet. Bias from `% 32` on a uniform
 * byte is negligible for this length.
 */
function generateSecret(): string {
  const out: string[] = [];
  const buf = randomBytes(RUNNER_AGENT_TOKEN_SECRET_LENGTH);
  for (let i = 0; i < RUNNER_AGENT_TOKEN_SECRET_LENGTH; i++) {
    out.push(BASE32_ALPHABET[buf[i]! & 0x1f]!);
  }
  return out.join('');
}

/**
 * Job payload that lands on the per-org agent queue. Matches the
 * orchestrator's `enqueueRunnerStep` shape — duplicated here so the API
 * doesn't pull the orchestrator package just for a type.
 */
export interface AgentJobPayload {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentRef: string;
  /**
   * Added by `/poll` for the claiming agent only: base64url key that
   * verifies the signatures on this step's sandbox ops.
   */
  opsKey?: string;
}

/** The claimed job plus the key that verifies its sandbox ops. */
function withOpsKey(job: AgentJobPayload): AgentJobPayload {
  // Whatever the queue entry held, only the API sets the key.
  return { ...job, opsKey: stepOpsKey(job.stepId).toString('base64url') };
}

/** Pool scope shared by every runner-agent long-poll for one org. */
export function longPollScope(organizationId: string): string {
  return `org:${organizationId}`;
}

/**
 * Maps an exhausted blocking-connection pool to 429, so the agent backs
 * off instead of the request failing with a 500.
 */
export async function blockingOrTooMany<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BlockingRedisPoolExhaustedError) {
      throw new HttpException(
        { code: 'TOO_MANY_LONG_POLLS', message: err.message },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw err;
  }
}

@Injectable()
export class RunnerAgentService {
  constructor(
    private prisma: PrismaService,
    private queues: QueueService,
    private tenant: TenantContextService,
  ) {}

  /**
   * Issue a new agent + return the plaintext token exactly once. The
   * caller must be an org admin (guard enforced at the controller).
   * Caller-supplied `name` is a free-form display label (e.g. "homelab-1").
   */
  async issue(input: { name: string }): Promise<IssuedRunnerAgent> {
    const t = this.tenant.require();
    const secret = generateSecret();
    const token = `${RUNNER_AGENT_TOKEN_PREFIX}${t.organizationSlug}_${secret}`;
    const tokenHash = hashToken(token);
    // 14-char display prefix is enough to distinguish agents in the UI
    // without leaking enough to brute-force the rest. `mca_<slug>_<6>`
    // takes the first 6 base32 chars of the secret.
    const prefixLen = `${RUNNER_AGENT_TOKEN_PREFIX}${t.organizationSlug}_`.length + 6;
    const displayPrefix = token.slice(0, prefixLen);

    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.runnerAgent.create({
        data: {
          organizationId: t.organizationId,
          name: input.name,
          tokenHash,
          prefix: displayPrefix,
          createdByUserId: t.userId,
        },
      }),
    );

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'runnerAgent.created',
          target: { runnerAgentId: row.id },
          metadata: { name: row.name, prefix: row.prefix },
        },
      }),
    );

    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      createdAt: row.createdAt,
      token,
    };
  }

  async list(): Promise<RunnerAgentSummary[]> {
    const t = this.tenant.require();
    const rows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.runnerAgent.findMany({
        where: { organizationId: t.organizationId },
        orderBy: [{ revokedAt: 'asc' }, { createdAt: 'desc' }],
      }),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
      revokedAt: r.revokedAt,
      agentVersion: r.agentVersion,
    }));
  }

  async revoke(id: string): Promise<void> {
    const t = this.tenant.require();
    const found = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.runnerAgent.findFirst({ where: { id, organizationId: t.organizationId } }),
    );
    if (!found) throw new NotFoundException();
    if (found.revokedAt) return;

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.runnerAgent.update({
        where: { id, organizationId: t.organizationId },
        data: { revokedAt: new Date() },
      }),
    );

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'runnerAgent.revoked',
          target: { runnerAgentId: id },
          metadata: { name: found.name, prefix: found.prefix },
        },
      }),
    );
  }

  /**
   * Authenticate a bearer token from the runner-agent's outbound calls
   * (`/v1/runner-agent/*`). Returns the agent identity on hit + bumps
   * `lastSeenAt`. Throws 401 on any miss (unknown / revoked).
   *
   * Bypasses RLS via `withSystem` because the org isn't known until
   * after the lookup — every subsequent query in the caller is expected
   * to switch to `withTenant(agent.organizationId, …)`.
   */
  async resolveAgent(bearer: string, agentVersion?: string): Promise<AgentIdentity> {
    if (!bearer.startsWith(RUNNER_AGENT_TOKEN_PREFIX)) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    const tokenHash = hashToken(bearer);
    const row = await this.prisma.withSystem((tx) =>
      tx.runnerAgent.findUnique({
        where: { tokenHash },
        include: { organization: { select: { slug: true } } },
      }),
    );
    if (!row || row.revokedAt) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    if (row.boundStepId) {
      // A per-step token dies with its step, even if the supervisor
      // never got to revoke it (crash, redeploy).
      const step = await this.prisma.withSystem((tx) =>
        tx.agentStep.findUnique({
          where: { id: row.boundStepId! },
          select: { organizationId: true, status: true },
        }),
      );
      if (
        !step ||
        step.organizationId !== row.organizationId ||
        TERMINAL_STEP_STATUSES.has(step.status)
      ) {
        throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
      }
    }

    // Fire-and-forget `lastSeenAt` (and optional version) bump. Failure
    // must not block the request — a transient write error would
    // poison every poll/hello otherwise.
    void this.prisma
      .withSystem((tx) =>
        tx.runnerAgent.update({
          where: { id: row.id },
          data: {
            lastSeenAt: new Date(),
            ...(agentVersion ? { agentVersion } : {}),
          },
        }),
      )
      .catch(() => {});

    return {
      agentId: row.id,
      organizationId: row.organizationId,
      organizationSlug: row.organization.slug,
      agentName: row.name,
      boundStepId: row.boundStepId,
    };
  }

  /**
   * Trade a per-step agent's one-time code for its bearer token. The
   * code works once and only until `exchangeCodeExpiresAt`; the token
   * keeps the row's step binding and expiry. Answers 401 on any miss so
   * a caller can't tell an unknown code from a used one.
   */
  async exchangeCode(code: string): Promise<{ token: string; expiresAt: Date | null }> {
    if (!code.startsWith(RUNNER_AGENT_EXCHANGE_CODE_PREFIX)) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    const codeHash = hashToken(code);
    const row = await this.prisma.withSystem((tx) =>
      tx.runnerAgent.findUnique({
        where: { exchangeCodeHash: codeHash },
        include: { organization: { select: { slug: true } } },
      }),
    );
    const now = new Date();
    if (
      !row ||
      row.revokedAt ||
      !row.exchangeCodeExpiresAt ||
      row.exchangeCodeExpiresAt.getTime() <= now.getTime() ||
      (row.expiresAt && row.expiresAt.getTime() <= now.getTime())
    ) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    const token = `${RUNNER_AGENT_TOKEN_PREFIX}${row.organization.slug}_${generateSecret()}`;
    const prefixLen = `${RUNNER_AGENT_TOKEN_PREFIX}${row.organization.slug}_`.length + 6;
    // Single use: only the request that clears the code gets a token.
    const claimed = await this.prisma.withSystem((tx) =>
      tx.runnerAgent.updateMany({
        where: { id: row.id, exchangeCodeHash: codeHash, revokedAt: null },
        data: {
          tokenHash: hashToken(token),
          prefix: token.slice(0, prefixLen),
          exchangeCodeHash: null,
          exchangeCodeExpiresAt: null,
        },
      }),
    );
    if (claimed.count !== 1) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    return { token, expiresAt: row.expiresAt };
  }

  /**
   * Long-poll for the next agent job (V2.af / #766). Blocks up to
   * `timeoutSec` seconds on the per-org agent queue. Returns null on
   * timeout, or the parsed job payload on hit.
   *
   * Pause semantics (V2.af / #768 / "Pause means silence" rule):
   * if the org has `runsPausedAt` set, this method does NOT pop the
   * queue — it sleeps out the long-poll budget and returns null. Jobs
   * stay queued; the next poll after resume picks them up naturally.
   * No new step state to manage; matches the project-level pause's
   * forward-looking semantics.
   *
   * Uses raw Redis BRPOP — see `agentQueueKey` for the rationale. The
   * BRPOP runs on a dedicated connection (`withBlockingConnection`), never
   * the shared one, and the number of concurrent long-polls per org is
   * capped; over the cap the call answers 429 so the agent backs off.
   */
  async pollNextJob(
    agent: Pick<AgentIdentity, 'agentId' | 'organizationId' | 'boundStepId'>,
    timeoutSec: number,
  ): Promise<AgentJobPayload | null> {
    const { organizationId } = agent;
    const orgPause = await this.prisma.withSystem((tx) =>
      tx.organization.findUnique({
        where: { id: organizationId },
        select: { runsPausedAt: true },
      }),
    );
    if (orgPause?.runsPausedAt) {
      // Sleep so we honor the long-poll budget — the agent expects
      // the request to take ~timeoutSec on idle. Returning instantly
      // would create a busy loop on the agent side.
      await new Promise((resolve) => setTimeout(resolve, timeoutSec * 1000));
      return null;
    }
    const key = agentQueueKey(organizationId);
    if (agent.boundStepId) {
      return this.claimBoundStep(agent as AgentIdentity, key, timeoutSec);
    }
    const result = await blockingOrTooMany(() =>
      this.queues.withBlockingConnection(longPollScope(organizationId), (redis) =>
        redis.brpop(key, timeoutSec),
      ),
    );
    if (!result) return null;
    // ioredis returns [key, value]; defensive parsing below covers a
    // malformed payload (e.g. an orchestrator writing the wrong shape)
    // by surfacing as null rather than a 500 from JSON.parse.
    const [, raw] = result;
    let parsed: AgentJobPayload;
    try {
      parsed = JSON.parse(raw) as AgentJobPayload;
    } catch {
      return null;
    }
    if (!(await this.stepIsLiveInOrg(organizationId, parsed?.stepId))) return null;
    await this.recordClaim(parsed.stepId, agent.agentId);
    return withOpsKey(parsed);
  }

  /**
   * Per-step agents take only their own step's claim off the org queue,
   * never another step's. Waits (up to `timeoutSec`) for the claim to
   * appear, since the agent can start before the orchestrator pushes it.
   */
  private async claimBoundStep(
    agent: AgentIdentity,
    key: string,
    timeoutSec: number,
  ): Promise<AgentJobPayload | null> {
    const stepId = agent.boundStepId!;
    const redis = this.queues.connectionHandle();
    const deadline = Date.now() + timeoutSec * 1000;
    for (;;) {
      const entries = await redis.lrange(key, 0, -1);
      for (const raw of entries) {
        let parsed: AgentJobPayload;
        try {
          parsed = JSON.parse(raw) as AgentJobPayload;
        } catch {
          continue;
        }
        if (parsed?.stepId !== stepId) continue;
        // LREM tells us whether we, not a concurrent poll, removed it.
        if ((await redis.lrem(key, 1, raw)) !== 1) continue;
        if (!(await this.stepIsLiveInOrg(agent.organizationId, stepId))) return null;
        await this.recordClaim(stepId, agent.agentId);
        return withOpsKey(parsed);
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, BOUND_CLAIM_POLL_MS));
    }
  }

  private async stepIsLiveInOrg(organizationId: string, stepId: unknown): Promise<boolean> {
    if (typeof stepId !== 'string' || !stepId) return false;
    const step = await this.prisma.withTenant(organizationId, (tx) =>
      tx.agentStep.findUnique({
        where: { id: stepId },
        select: { organizationId: true, status: true },
      }),
    );
    return (
      !!step && step.organizationId === organizationId && !TERMINAL_STEP_STATUSES.has(step.status)
    );
  }

  private async recordClaim(stepId: string, agentId: string): Promise<void> {
    await this.queues
      .connectionHandle()
      .set(stepClaimKey(stepId), agentId, 'EX', stepClaimTtlSec());
  }

  /**
   * Whether `agent` may poll or answer `stepId`'s sandbox ops: the step
   * must belong to the agent's org, and the agent must be the one bound
   * to it (per-step agents) or the one that claimed it through `/poll`.
   * 404 otherwise, so other steps' existence isn't revealed.
   */
  async assertAgentOwnsStep(agent: AgentIdentity, stepId: string): Promise<void> {
    const step = await this.prisma.withTenant(agent.organizationId, (tx) =>
      tx.agentStep.findUnique({
        where: { id: stepId },
        select: { organizationId: true },
      }),
    );
    if (!step || step.organizationId !== agent.organizationId) {
      throw new NotFoundException();
    }
    if (agent.boundStepId) {
      if (agent.boundStepId !== stepId) throw new NotFoundException();
      return;
    }
    const claimedBy = await this.queues.connectionHandle().get(stepClaimKey(stepId));
    if (claimedBy !== agent.agentId) throw new NotFoundException();
  }
}
