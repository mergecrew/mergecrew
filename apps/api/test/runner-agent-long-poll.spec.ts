/**
 * Runner-agent long-polls must not hold the API's shared Redis
 * connection. BRPOP blocks the socket it runs on, so on the shared
 * connection a few idle agent polls would delay every queue write (step
 * replies, webhooks, run.due) and the health check, and a sandbox-op
 * dispatch waiting for its result would block the agent's own result
 * write until the dispatch timed out.
 *
 * Runs against a real Redis (CI provides one via REDIS_URL).
 */
import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { QueueService } from '../src/common/queue.service';
import type { PrismaService } from '../src/common/prisma.service';
import type { TenantContextService } from '../src/common/tenant-context.service';
import { RunnerAgentService } from '../src/modules/runner-agent/runner-agent.service';
import {
  SandboxOpsService,
  opWaitSec,
  opsKey,
} from '../src/modules/runner-agent/sandbox-ops.service';

const describeWithRedis = process.env.REDIS_URL ? describe : describe.skip;

// pollNextJob reads the org's pause flag first; nothing else touches the DB.
const prisma = {
  withSystem: async (fn: (tx: unknown) => unknown) =>
    fn({ organization: { findUnique: async () => ({ runsPausedAt: null }) } }),
} as unknown as PrismaService;

const agent = (organizationId: string) => ({
  agentId: randomUUID(),
  organizationId,
  boundStepId: null,
});

describeWithRedis('runner-agent long-polls use dedicated Redis connections', () => {
  const ENV = [
    'RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG',
    'RUNNER_AGENT_OP_PICKUP_TIMEOUT_SEC',
  ] as const;
  let queues: QueueService;
  let agents: RunnerAgentService;
  let ops: SandboxOpsService;

  beforeAll(() => {
    process.env.RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG = '3';
    process.env.RUNNER_AGENT_OP_PICKUP_TIMEOUT_SEC = '1';
    queues = new QueueService();
    agents = new RunnerAgentService(prisma, queues, {} as TenantContextService);
    ops = new SandboxOpsService(queues, prisma);
  });

  afterAll(async () => {
    await queues.onModuleDestroy();
    for (const k of ENV) delete process.env[k];
  });

  it('idle agent polls do not delay commands on the shared connection', async () => {
    const orgs = [randomUUID(), randomUUID(), randomUUID()];
    const polls = orgs.map((org) => agents.pollNextJob(agent(org), 2));
    // Give the BRPOPs time to reach Redis.
    await new Promise((r) => setTimeout(r, 200));

    const started = Date.now();
    await queues.connectionHandle().ping();
    const pingMs = Date.now() - started;

    // On the shared connection this waited for the BRPOP timeout (~2s).
    expect(pingMs).toBeLessThan(500);
    await expect(Promise.all(polls)).resolves.toEqual([null, null, null]);
  });

  it('an agent result reaches a waiting dispatch on the same API instance', async () => {
    const org = randomUUID();
    const stepId = `step-${randomUUID()}`;
    const dispatched = ops.dispatch(stepId, 'exec', { cmd: 'true' });

    // Agent side: take the op off the step's queue and answer it.
    const op = await ops.pollNextOp(org, stepId, 5);
    expect(op?.op).toBe('exec');
    const answered = Date.now();
    await ops.postResult(stepId, op!.opId, { ok: true, result: { exitCode: 0 } });

    const result = await dispatched;
    expect(result).toEqual({ ok: true, result: { exitCode: 0 } });
    // Before, the result write queued behind the dispatch's own BRPOP.
    expect(Date.now() - answered).toBeLessThan(1000);
    await queues.connectionHandle().del(opsKey(stepId));
  });

  it('caps concurrent long-polls per org and answers 429 over the cap', async () => {
    const org = randomUUID();
    const polls = [1, 2, 3].map(() => agents.pollNextJob(agent(org), 1));
    await new Promise((r) => setTimeout(r, 50));

    let status: number | undefined;
    try {
      await agents.pollNextJob(agent(org), 1);
    } catch (err) {
      status = err instanceof HttpException ? err.getStatus() : undefined;
    }
    expect(status).toBe(429);

    // Other orgs are unaffected by this org's polls.
    await expect(agents.pollNextJob(agent(randomUUID()), 1)).resolves.toBeNull();
    await Promise.all(polls);
    // Slots are released once the polls finish.
    await expect(agents.pollNextJob(agent(org), 1)).resolves.toBeNull();
  });

  it('gives up quickly when no agent takes the op, and withdraws it', async () => {
    const stepId = `step-${randomUUID()}`;
    const started = Date.now();
    let code: string | undefined;
    try {
      await ops.dispatch(stepId, 'exec', { cmd: 'true', timeoutMs: 600_000 });
    } catch (err) {
      code = ((err as HttpException).getResponse() as { code?: string }).code;
    }
    expect(code).toBe('SANDBOX_OP_NOT_PICKED_UP');
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await queues.connectionHandle().llen(opsKey(stepId))).toBe(0);
  });

  it('an op the agent took gets its own budget beyond the pickup window', async () => {
    const org = randomUUID();
    const stepId = `step-${randomUUID()}`;
    const dispatched = ops.dispatch(stepId, 'exec', { cmd: 'sleep', timeoutMs: 10_000 });
    const op = await ops.pollNextOp(org, stepId, 5);
    // Answer after the 1s pickup window has passed.
    await new Promise((r) => setTimeout(r, 1_500));
    await ops.postResult(stepId, op!.opId, { ok: true, result: { exitCode: 0 } });
    await expect(dispatched).resolves.toEqual({ ok: true, result: { exitCode: 0 } });
  });
});

describe('opWaitSec', () => {
  it('exec waits its own timeout plus a minute, capped at 15 minutes', () => {
    expect(opWaitSec('exec', { timeoutMs: 30_000 })).toBe(90);
    expect(opWaitSec('exec', { timeoutMs: 60 * 60_000 })).toBe(900);
    expect(opWaitSec('exec', {})).toBe(600);
  });
  it('start gets 5 minutes, other ops 2', () => {
    expect(opWaitSec('start', {})).toBe(300);
    expect(opWaitSec('readFile', {})).toBe(120);
    expect(opWaitSec('stop', {})).toBe(120);
  });
});
