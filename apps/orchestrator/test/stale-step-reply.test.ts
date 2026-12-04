/**
 * A step reply from a dispatch that is no longer the step's current one
 * changes nothing. After a heartbeat re-dispatch the previous runner may
 * still be alive; whatever it reports (failed, completed, a gate, a rate
 * limit, the run's budget) must not touch the step or the run the new
 * dispatch is running. The current dispatch's reply applies as before.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import pino from 'pino';
import { RUN_BUDGET_EXHAUSTED } from '@mergecrew/domain';
import { buildClientForUrl, signStepCredential } from '@mergecrew/db';
import { Orchestrator } from '../src/orchestrator.js';
import type { Eventlog } from '@mergecrew/eventlog';
import { integrationEnv } from './integration-env.js';

const env = integrationEnv({ db: true, redis: true });

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const TEST_PREFIX = `stale-reply-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));

const recorded: Array<{ type: string; agentStepId?: string | null; dailyRunId?: string }> = [];
const eventlog = {
  emit: async (e: { type: string; agentStepId?: string | null; dailyRunId?: string }) => {
    recorded.push({ type: e.type, agentStepId: e.agentStepId ?? null, dailyRunId: e.dailyRunId });
  },
} as unknown as Eventlog;

const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }) }),
);

interface Seed {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
}

const orgs: string[] = [];

/** A running step on its second dispatch (generation 2). */
async function seed(slug: string): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${slug}`, name: `Stale ${slug}` },
  });
  orgs.push(org.id);
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P' },
  });
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: {
        lifecycle: { workflows: [{ id: 'wf-1', agents: ['builder'] }] },
        agents: { builder: { kind: 'Coder' } },
      } as any,
    },
  });
  const run = await prisma.dailyRun.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      lifecycleId: lifecycle.id,
      scheduledAt: new Date(),
      startedAt: new Date(),
      status: 'running',
    },
  });
  const wfr = await prisma.workflowRun.create({
    data: {
      organizationId: org.id,
      dailyRunId: run.id,
      workflowId: 'wf-1',
      status: 'running',
      startedAt: new Date(),
    },
  });
  const step = await prisma.agentStep.create({
    data: {
      organizationId: org.id,
      workflowRunId: wfr.id,
      agentKind: 'Coder',
      agentInstanceId: '00000000-0000-4000-a000-000000000001',
      status: 'running',
      input: { agentRef: 'builder' } as any,
      startedAt: new Date(),
      heartbeatAt: new Date(),
      credentialGeneration: 2,
    },
  });
  return {
    organizationId: org.id,
    projectId: project.id,
    runId: run.id,
    workflowRunId: wfr.id,
    stepId: step.id,
  };
}

type Reply = Parameters<Orchestrator['onStepReply']>[0];

function reply(s: Seed, outcome: Reply['outcome'], extra: Partial<Reply> = {}) {
  return orchestrator.onStepReply({
    organizationId: s.organizationId,
    projectId: s.projectId,
    runId: s.runId,
    workflowRunId: s.workflowRunId,
    stepId: s.stepId,
    outcome,
    ...extra,
  });
}

async function snapshot(s: Seed) {
  const step = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });
  const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
  const wfr = await prisma.workflowRun.findUniqueOrThrow({ where: { id: s.workflowRunId } });
  const pauses = await prisma.runPause.count({ where: { dailyRunId: s.runId } });
  return { step, run: { status: run.status, metadata: run.metadata }, wfr: wfr.status, pauses };
}

beforeAll(async () => {
  if (!env.ready) return;
  const q = new Queue('runner.step.instance', { connection: conn });
  await q.obliterate({ force: true }).catch(() => {});
  await q.close();
});

afterAll(async () => {
  if (!env.ready) return;
  for (const organizationId of orgs) {
    await prisma.runPause.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.agentStep.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.runnerProfile.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.organization.delete({ where: { id: organizationId } }).catch(() => {});
  }
  await prisma.$disconnect();
  await conn.quit();
});

env.describe('step replies after a re-dispatch', () => {
  it('a stale reply changes neither the step nor the run, whatever it reports', async () => {
    const s = await seed('stale');
    const before = await snapshot(s);
    const stale = { credentialGeneration: 1 };
    recorded.length = 0;

    await reply(s, { kind: 'failed', reason: 'runner_threw: old runner' }, stale);
    await reply(s, { kind: 'cancelled' }, stale);
    await reply(s, { kind: 'gated_reject', reason: 'declined' }, stale);
    await reply(s, { kind: 'completed', output: 'old output', totalTokens: 10 }, stale);
    await reply(
      s,
      { kind: 'gate_pending', approvalId: '00000000-0000-4000-a000-0000000000aa' },
      stale,
    );
    await reply(s, { kind: 'rate_limited', retryAfterMs: 60_000 }, stale);
    await reply(
      s,
      { kind: 'budget_exhausted', reason: `${RUN_BUDGET_EXHAUSTED}: $5 of $5` },
      stale,
    );
    // A reply with no generation field but an older credential.
    const oldCredential = signStepCredential(
      {
        stepId: s.stepId,
        organizationId: s.organizationId,
        projectId: s.projectId,
        generation: 1,
        expiresAt: Date.now() + 60_000,
      },
      Buffer.from('k'.repeat(40)),
    );
    await reply(s, { kind: 'failed', reason: 'old' }, { stepCredential: oldCredential });
    // A reply from before generations existed (0) once the step has one.
    await reply(s, { kind: 'failed', reason: 'legacy' });

    expect(await snapshot(s)).toEqual(before);
    expect(recorded.filter((e) => e.dailyRunId === s.runId)).toEqual([]);
  });

  it('the current dispatch fails the step', async () => {
    const s = await seed('current-failed');
    await reply(s, { kind: 'failed', reason: 'tests failed' }, { credentialGeneration: 2 });
    const after = await snapshot(s);
    expect(after.step).toMatchObject({ status: 'failed', failureReason: 'tests failed' });
    expect(after.step.finishedAt).not.toBeNull();
    expect(recorded.some((e) => e.type === 'AGENT_STEP_FAILED' && e.agentStepId === s.stepId)).toBe(
      true,
    );
  });

  it('the current dispatch completes the step, with the generation read from its credential', async () => {
    const s = await seed('current-done');
    const credential = signStepCredential(
      {
        stepId: s.stepId,
        organizationId: s.organizationId,
        projectId: s.projectId,
        generation: 2,
        expiresAt: Date.now() + 60_000,
      },
      Buffer.from('k'.repeat(40)),
    );
    await reply(
      s,
      { kind: 'completed', output: 'new output', totalTokens: 10 },
      { stepCredential: credential },
    );
    const after = await snapshot(s);
    expect(after.step).toMatchObject({ status: 'done', output: 'new output' });
  });

  it('the current dispatch pauses the run on a gate and on a rate limit', async () => {
    const gate = await seed('current-gate');
    await reply(
      gate,
      { kind: 'gate_pending', approvalId: '00000000-0000-4000-a000-0000000000bb' },
      { credentialGeneration: 2 },
    );
    const g = await snapshot(gate);
    expect(g.step.status).toBe('paused_gate');
    expect(g.run.status).toBe('paused_gate');

    const rl = await seed('current-rate');
    await reply(rl, { kind: 'rate_limited', retryAfterMs: 60_000 }, { credentialGeneration: 2 });
    const r = await snapshot(rl);
    expect(r.run.status).toBe('paused_rate_limit');
    expect(r.pauses).toBe(1);
  });

  it("the current dispatch stops the run on the run's budget", async () => {
    const s = await seed('current-budget');
    await reply(
      s,
      { kind: 'budget_exhausted', reason: `${RUN_BUDGET_EXHAUSTED}: $5 of $5` },
      { credentialGeneration: 2 },
    );
    const after = await snapshot(s);
    expect(after.step.status).toBe('failed');
    expect(after.run.status).toBe('failed');
    expect(after.wfr).toBe('failed');
  });
});
