/**
 * Sandbox ops for bring-your-own runners:
 *   - dispatch needs the supervisor's per-step dispatch token, not just
 *     the shared internal bearer;
 *   - every dispatched op is signed with the step's key, which only the
 *     claiming agent receives (on /poll);
 *   - ops that reach the step's list without going through dispatch are
 *     dropped before an agent sees them.
 */
import { createHash, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { PrismaService } from '../src/common/prisma.service';
import type { QueueService } from '../src/common/queue.service';
import type { TenantContextService } from '../src/common/tenant-context.service';
import {
  isValidSignedOp,
  resetOpsSigningCache,
  signOp,
  stepOpsKey,
} from '../src/modules/runner-agent/ops-signing';
import {
  RunnerAgentService,
  agentQueueKey,
} from '../src/modules/runner-agent/runner-agent.service';
import { SandboxOpsService, opsKey } from '../src/modules/runner-agent/sandbox-ops.service';
import { ORG_A } from './helpers';

type Row = Record<string, any>;

function setup() {
  const steps: Row[] = [];
  const lists = new Map<string, string[]>();
  const kv = new Map<string, string>();
  const tx = {
    agentStep: {
      findUnique: async ({ where }: { where: Row }) => steps.find((s) => s.id === where.id) ?? null,
    },
    organization: { findUnique: async () => ({ runsPausedAt: null }) },
  };
  const prisma = {
    withSystem: async (fn: (t: unknown) => unknown) => fn(tx),
    withTenant: async (_o: string, fn: (t: unknown) => unknown) => fn(tx),
  } as unknown as PrismaService;
  const list = (k: string) => {
    if (!lists.has(k)) lists.set(k, []);
    return lists.get(k)!;
  };
  const redis = {
    lpush: async (k: string, v: string) => list(k).unshift(v),
    expire: async () => 1,
    set: async (k: string, v: string) => kv.set(k, v),
    get: async (k: string) => kv.get(k) ?? null,
  };
  const queues = {
    connectionHandle: () => redis,
    withBlockingConnection: async (_s: string, fn: (c: unknown) => unknown) =>
      fn({
        // Waits briefly like a real BRPOP, so a dispatch can see a
        // result posted after it started waiting.
        brpop: async (k: string) => {
          for (let i = 0; i < 50; i++) {
            const v = list(k).pop();
            if (v !== undefined) return [k, v];
            await new Promise((r) => setTimeout(r, 10));
          }
          return null;
        },
      }),
  } as unknown as QueueService;
  return {
    steps,
    lists,
    ops: new SandboxOpsService(queues, prisma),
    agents: new RunnerAgentService(prisma, queues, {} as TenantContextService),
  };
}

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

async function status(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return 200;
  } catch (err) {
    return err instanceof HttpException ? err.getStatus() : undefined;
  }
}

describe('sandbox-op dispatch token', () => {
  it('requires the step dispatch token registered by the supervisor', async () => {
    const ctx = setup();
    const stepId = randomUUID();
    const token = 'tok-' + randomUUID();
    ctx.steps.push({
      id: stepId,
      status: 'running',
      dispatchTokenHash: sha(token),
      dispatchTokenExpiresAt: new Date(Date.now() + 60_000),
    });

    expect(await status(ctx.ops.assertDispatchToken(stepId, token))).toBe(200);
    expect(await status(ctx.ops.assertDispatchToken(stepId, undefined))).toBe(401);
    expect(await status(ctx.ops.assertDispatchToken(stepId, 'tok-wrong'))).toBe(401);
    expect(await status(ctx.ops.assertDispatchToken(randomUUID(), token))).toBe(401);
  });

  it('refuses an expired token, a cleared token, and a finished step', async () => {
    const ctx = setup();
    const token = 'tok-' + randomUUID();
    const row = {
      id: randomUUID(),
      status: 'running',
      dispatchTokenHash: sha(token),
      dispatchTokenExpiresAt: new Date(Date.now() - 1),
    };
    ctx.steps.push(row);
    expect(await status(ctx.ops.assertDispatchToken(row.id, token))).toBe(401);

    row.dispatchTokenExpiresAt = new Date(Date.now() + 60_000);
    row.status = 'completed';
    expect(await status(ctx.ops.assertDispatchToken(row.id, token))).toBe(401);

    row.status = 'running';
    (row as Row).dispatchTokenHash = null;
    expect(await status(ctx.ops.assertDispatchToken(row.id, token))).toBe(401);
  });
});

describe('signed sandbox ops', () => {
  afterEach(() => {
    delete process.env.RUNNER_AGENT_OPS_SIGNING_KEY;
    resetOpsSigningCache();
  });

  it('dispatch signs the op; the agent poll receives it intact', async () => {
    const ctx = setup();
    const stepId = randomUUID();
    const pending = ctx.ops.dispatch(stepId, 'exec', { cmd: 'npm', args: ['test'] });
    const op = await ctx.ops.pollNextOp(ORG_A, stepId, 1);
    expect(op).not.toBeNull();
    expect(isValidSignedOp(stepId, op)).toBe(true);
    expect(JSON.parse(op!.signed!)).toMatchObject({
      v: 1,
      stepId,
      op: 'exec',
      args: { cmd: 'npm', args: ['test'] },
    });
    await ctx.ops.postResult(stepId, op!.opId, { ok: true, result: {} });
    await expect(pending).resolves.toEqual({ ok: true, result: {} });
  });

  it('drops ops pushed straight onto the list, unsigned or signed for another step', async () => {
    const ctx = setup();
    const stepId = randomUUID();
    const key = opsKey(stepId);
    ctx.lists.set(key, [
      JSON.stringify({ opId: 'x', op: 'exec', args: { cmd: 'id' } }),
      JSON.stringify(signOp({ stepId: randomUUID(), opId: 'y', op: 'exec', args: {} })),
    ]);
    await expect(ctx.ops.pollNextOp(ORG_A, stepId, 1)).resolves.toBeNull();
    await expect(ctx.ops.pollNextOp(ORG_A, stepId, 1)).resolves.toBeNull();
  });

  it('a tampered signed op fails verification', () => {
    const stepId = randomUUID();
    const op = signOp({ stepId, opId: 'a', op: 'exec', args: { cmd: 'npm' } });
    expect(isValidSignedOp(stepId, op)).toBe(true);
    expect(isValidSignedOp(stepId, { ...op, signed: op.signed.replace('npm', 'sh') })).toBe(false);
    expect(isValidSignedOp(stepId, { ...op, op: 'writeFile' })).toBe(false);
  });

  it('passes the unsigned step-done stop signal', () => {
    expect(isValidSignedOp(randomUUID(), { opId: 'done', op: 'step-done', args: {} })).toBe(true);
  });

  it('step keys differ per step and per signing root', () => {
    const a = stepOpsKey('step-a');
    expect(a.equals(stepOpsKey('step-b'))).toBe(false);
    process.env.RUNNER_AGENT_OPS_SIGNING_KEY = 'x'.repeat(64);
    resetOpsSigningCache();
    expect(stepOpsKey('step-a').equals(a)).toBe(false);
  });

  it("/poll hands the claiming agent its step's key, never one from the queue entry", async () => {
    const ctx = setup();
    const stepId = randomUUID();
    ctx.steps.push({ id: stepId, organizationId: ORG_A, status: 'running' });
    ctx.lists.set(agentQueueKey(ORG_A), [
      JSON.stringify({ organizationId: ORG_A, stepId, opsKey: 'attacker-chosen' }),
    ]);
    const job = await ctx.agents.pollNextJob(
      { agentId: randomUUID(), organizationId: ORG_A, boundStepId: null },
      1,
    );
    expect(job?.opsKey).toBe(stepOpsKey(stepId).toString('base64url'));
  });
});
