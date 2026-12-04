/**
 * Per-step runner-agent credentials (GitHub Actions, Fargate BYO):
 *   - the launched agent gets a one-time code, exchanged once for a token;
 *   - the token expires, dies with its step, and acts on that step only;
 *   - an admin-enrolled agent acts only on steps it claimed through /poll;
 *   - agents can't report step progress or outcomes (supervisor-only).
 */
import { createHash, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { PrismaService } from '../src/common/prisma.service';
import type { QueueService } from '../src/common/queue.service';
import type { TenantContextService } from '../src/common/tenant-context.service';
import { RunnerAgentPublicController } from '../src/modules/runner-agent/runner-agent-public.controller';
import {
  RunnerAgentService,
  agentQueueKey,
  stepClaimKey,
  type AgentIdentity,
} from '../src/modules/runner-agent/runner-agent.service';
import { ORG_A, ORG_B } from './helpers';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

type Row = Record<string, any>;

function setup() {
  const agents: Row[] = [];
  const steps: Row[] = [];
  const kv = new Map<string, string>();
  const lists = new Map<string, string[]>();

  const tx = {
    runnerAgent: {
      findUnique: async ({ where }: { where: Row }) => {
        const [k, v] = Object.entries(where)[0]!;
        const row = agents.find((a) => a[k] === v);
        return row
          ? { ...row, organization: { slug: row.organizationId === ORG_A ? 'acme' : 'beta' } }
          : null;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const hits = agents.filter((a) => Object.entries(where).every(([k, v]) => a[k] === v));
        hits.forEach((a) => Object.assign(a, data));
        return { count: hits.length };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = agents.find((a) => a.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    agentStep: {
      findUnique: async ({ where }: { where: Row }) => steps.find((s) => s.id === where.id) ?? null,
    },
    organization: { findUnique: async () => ({ runsPausedAt: null }) },
  };
  const prisma = {
    withSystem: async (fn: (t: unknown) => unknown) => fn(tx),
    withTenant: async (_org: string, fn: (t: unknown) => unknown) => fn(tx),
  } as unknown as PrismaService;

  const redis = {
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: string) => {
      kv.set(k, v);
      return 'OK';
    },
    lrange: async (k: string) => [...(lists.get(k) ?? [])],
    lrem: async (k: string, _n: number, v: string) => {
      const l = lists.get(k) ?? [];
      const i = l.indexOf(v);
      if (i < 0) return 0;
      l.splice(i, 1);
      return 1;
    },
  };
  const queues = {
    connectionHandle: () => redis,
    withBlockingConnection: async (_scope: string, fn: (c: unknown) => unknown) =>
      fn({
        brpop: async (k: string) => {
          const l = lists.get(k) ?? [];
          const v = l.pop();
          return v === undefined ? null : [k, v];
        },
      }),
  } as unknown as QueueService;

  const service = new RunnerAgentService(prisma, queues, {} as TenantContextService);
  return { service, agents, steps, kv, lists };
}

function addStep(ctx: ReturnType<typeof setup>, org = ORG_A, status = 'running') {
  const id = randomUUID();
  ctx.steps.push({ id, organizationId: org, status });
  return id;
}

function addPerStepAgent(
  ctx: ReturnType<typeof setup>,
  stepId: string,
  overrides: Row = {},
): { id: string; code: string } {
  const id = randomUUID();
  const code = `mcx_acme_${randomUUID().replace(/-/g, '').toUpperCase()}`;
  ctx.agents.push({
    id,
    organizationId: ORG_A,
    name: `github-actions-step-${stepId}`,
    tokenHash: sha(randomUUID()),
    prefix: 'mcx_acme_',
    revokedAt: null,
    boundStepId: stepId,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    exchangeCodeHash: sha(code),
    exchangeCodeExpiresAt: new Date(Date.now() + 15 * 60_000),
    ...overrides,
  });
  return { id, code };
}

async function status(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return 200;
  } catch (err) {
    return err instanceof HttpException ? err.getStatus() : undefined;
  }
}

describe('per-step runner-agent tokens', () => {
  it('exchanges a one-time code for a working token exactly once', async () => {
    const ctx = setup();
    const stepId = addStep(ctx);
    const { code } = addPerStepAgent(ctx, stepId);

    const { token } = await ctx.service.exchangeCode(code);
    expect(token).toMatch(/^mca_acme_[A-Z2-7]{26}$/);
    const identity = await ctx.service.resolveAgent(token);
    expect(identity.boundStepId).toBe(stepId);

    expect(await status(ctx.service.exchangeCode(code))).toBe(401);
  });

  it('refuses an expired code and a code whose agent was revoked', async () => {
    const ctx = setup();
    const stepId = addStep(ctx);
    const expired = addPerStepAgent(ctx, stepId, {
      exchangeCodeExpiresAt: new Date(Date.now() - 1),
    });
    const revoked = addPerStepAgent(ctx, stepId, { revokedAt: new Date() });
    expect(await status(ctx.service.exchangeCode(expired.code))).toBe(401);
    expect(await status(ctx.service.exchangeCode(revoked.code))).toBe(401);
    // A bearer token is not a code.
    expect(await status(ctx.service.exchangeCode('mca_acme_AAAA'))).toBe(401);
  });

  it('the token stops working once expired, revoked, or its step has ended', async () => {
    const ctx = setup();
    const stepId = addStep(ctx);
    const { id, code } = addPerStepAgent(ctx, stepId);
    const { token } = await ctx.service.exchangeCode(code);
    const row = ctx.agents.find((a) => a.id === id)!;

    row.expiresAt = new Date(Date.now() - 1);
    expect(await status(ctx.service.resolveAgent(token))).toBe(401);
    row.expiresAt = new Date(Date.now() + 60_000);
    expect(await status(ctx.service.resolveAgent(token))).toBe(200);

    ctx.steps.find((s) => s.id === stepId)!.status = 'completed';
    expect(await status(ctx.service.resolveAgent(token))).toBe(401);
    ctx.steps.find((s) => s.id === stepId)!.status = 'running';

    row.revokedAt = new Date();
    expect(await status(ctx.service.resolveAgent(token))).toBe(401);
  });

  it("a per-step agent's poll takes only its own step's claim", async () => {
    const ctx = setup();
    const mine = addStep(ctx);
    const other = addStep(ctx);
    const key = agentQueueKey(ORG_A);
    const claim = (stepId: string) => JSON.stringify({ organizationId: ORG_A, stepId, runId: 'r' });
    // BRPOP order would hand out `other` first.
    ctx.lists.set(key, [claim(mine), claim(other)]);

    const { code } = addPerStepAgent(ctx, mine);
    const identity = await ctx.service.resolveAgent((await ctx.service.exchangeCode(code)).token);
    const job = await ctx.service.pollNextJob(identity, 1);
    expect(job?.stepId).toBe(mine);
    expect(ctx.lists.get(key)).toEqual([claim(other)]);
  });

  it('sandbox ops: a per-step agent may act on its own step only', async () => {
    const ctx = setup();
    const mine = addStep(ctx);
    const other = addStep(ctx);
    const { code } = addPerStepAgent(ctx, mine);
    const identity = await ctx.service.resolveAgent((await ctx.service.exchangeCode(code)).token);

    expect(await status(ctx.service.assertAgentOwnsStep(identity, mine))).toBe(200);
    expect(await status(ctx.service.assertAgentOwnsStep(identity, other))).toBe(404);
  });

  it('sandbox ops: an enrolled agent may act only on steps it claimed', async () => {
    const ctx = setup();
    const stepId = addStep(ctx);
    const foreign = addStep(ctx, ORG_B);
    const claimer: AgentIdentity = {
      agentId: randomUUID(),
      organizationId: ORG_A,
      organizationSlug: 'acme',
      agentName: 'box-1',
      boundStepId: null,
    };
    const sibling: AgentIdentity = { ...claimer, agentId: randomUUID(), agentName: 'box-2' };

    // Nobody claimed it yet.
    expect(await status(ctx.service.assertAgentOwnsStep(claimer, stepId))).toBe(404);

    ctx.lists.set(agentQueueKey(ORG_A), [JSON.stringify({ organizationId: ORG_A, stepId })]);
    const job = await ctx.service.pollNextJob(claimer, 1);
    expect(job?.stepId).toBe(stepId);
    expect(ctx.kv.get(stepClaimKey(stepId))).toBe(claimer.agentId);

    expect(await status(ctx.service.assertAgentOwnsStep(claimer, stepId))).toBe(200);
    expect(await status(ctx.service.assertAgentOwnsStep(sibling, stepId))).toBe(404);
    expect(await status(ctx.service.assertAgentOwnsStep(claimer, foreign))).toBe(404);
  });

  it('drops a queued claim for a step that already ended', async () => {
    const ctx = setup();
    const stepId = addStep(ctx, ORG_A, 'cancelled');
    ctx.lists.set(agentQueueKey(ORG_A), [JSON.stringify({ organizationId: ORG_A, stepId })]);
    const identity = {
      agentId: randomUUID(),
      organizationId: ORG_A,
      boundStepId: null,
    };
    await expect(ctx.service.pollNextJob(identity, 1)).resolves.toBeNull();
    expect(ctx.kv.has(stepClaimKey(stepId))).toBe(false);
  });

  it('agents have no routes to report step progress or outcomes', () => {
    const proto = RunnerAgentPublicController.prototype as unknown as Record<string, unknown>;
    expect(proto.heartbeat).toBeUndefined();
    expect(proto.events).toBeUndefined();
    expect(proto.outcome).toBeUndefined();
    const svc = RunnerAgentService.prototype as unknown as Record<string, unknown>;
    expect(svc.recordStepOutcome).toBeUndefined();
  });
});
