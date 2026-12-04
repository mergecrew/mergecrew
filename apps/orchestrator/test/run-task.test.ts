/**
 * The task a run works on is saved on the run as it starts (handleRunDue),
 * for scheduled runs and for "Run now" without a specific task: the
 * oldest queued task, which the Planner / PM is about to claim. A run
 * started on a specific task keeps it; runs whose agents don't take
 * tasks stay untitled.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import { Orchestrator } from '../src/orchestrator.js';
import type { Eventlog } from '@mergecrew/eventlog';
import { integrationEnv } from './integration-env.js';

const env = integrationEnv({ db: true, redis: true });

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const TEST_PREFIX = `run-task-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));
const eventlog = { emit: async () => {} } as unknown as Eventlog;
const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }) }),
);

interface Seed {
  organizationId: string;
  projectId: string;
  lifecycleId: string;
}

async function seedProject(suffix: string, graphProfile: string, agents: string[] = []): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${suffix}`, name: `Run task ${suffix}` },
  });
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id]
    .filter(Boolean)
    .join(',');
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P', graphProfile },
  });
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: {
        lifecycle: { workflows: [{ id: 'wf-1', agents, out: [] }] },
        agents: { builder: { kind: 'Coder' }, discovery: { kind: 'Discovery' }, pm: { kind: 'PM' } },
      } as any,
    },
  });
  return { organizationId: org.id, projectId: project.id, lifecycleId: lifecycle.id };
}

async function queueTask(s: Seed, body: string, at: number, status = 'queued') {
  return prisma.intentInboxItem.create({
    data: { organizationId: s.organizationId, projectId: s.projectId, body, status, createdAt: new Date(at) },
  });
}

async function pendingRun(s: Seed, data: Record<string, unknown> = {}) {
  return prisma.dailyRun.create({
    data: {
      organizationId: s.organizationId,
      projectId: s.projectId,
      lifecycleId: s.lifecycleId,
      scheduledAt: new Date(),
      status: 'pending',
      metadata: { manual: true },
      ...data,
    },
  });
}

const seeds: Seed[] = [];

beforeAll(async () => {
  if (!env.ready) return;
  for (const name of ['runner.step.instance', 'runner.step'] as const) {
    const q = new Queue(name, { connection: conn });
    await q.obliterate({ force: true }).catch(() => {});
    await q.close();
  }
});

afterAll(async () => {
  if (!env.ready) return;
  for (const s of seeds) {
    const organizationId = s.organizationId;
    await prisma.agentStep.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.intentInboxItem.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.runnerProfile.deleteMany({ where: { organizationId } }).catch(() => {});
    await prisma.organization.delete({ where: { id: organizationId } }).catch(() => {});
  }
  await prisma.$disconnect();
  await conn.quit();
});

env.describe('handleRunDue: the run task', () => {
  it('saves the oldest queued task on a manual run whose planner will claim it', async () => {
    const s = await seedProject('manual', 'careful');
    seeds.push(s);
    await queueTask(s, 'withdrawn', 500, 'cancelled');
    const oldest = await queueTask(s, '[small] Add a CSV export\n\nFinance asked for it.', 1_000);
    await queueTask(s, 'Later task', 2_000);
    const run = await pendingRun(s);

    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId, runId: run.id, manual: true });

    const after = await prisma.dailyRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.status).toBe('running');
    expect(after).toMatchObject({
      taskTitle: 'Add a CSV export',
      taskGoal: 'Finance asked for it.',
      taskIntentId: oldest.id,
    });
  });

  it('saves it on a scheduled run the orchestrator creates', async () => {
    const s = await seedProject('cron', 'roster');
    seeds.push(s);
    const task = await queueTask(s, 'Fix the footer', 1_000);

    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId });

    const run = await prisma.dailyRun.findFirstOrThrow({ where: { projectId: s.projectId } });
    expect(run).toMatchObject({ taskTitle: 'Fix the footer', taskGoal: null, taskIntentId: task.id });
  });

  it('keeps the task a run was started on', async () => {
    const s = await seedProject('chosen', 'careful');
    seeds.push(s);
    await queueTask(s, 'Older task', 1_000);
    const chosen = await queueTask(s, 'The one I clicked', 2_000);
    const run = await pendingRun(s, { taskTitle: 'The one I clicked', taskIntentId: chosen.id });

    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId, runId: run.id, manual: true });

    const after = await prisma.dailyRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after).toMatchObject({ taskTitle: 'The one I clicked', taskIntentId: chosen.id });
  });

  it('leaves runs untitled when nothing is queued or no agent takes tasks', async () => {
    const empty = await seedProject('empty', 'careful');
    seeds.push(empty);
    await queueTask(empty, 'withdrawn', 1_000, 'cancelled');
    const r1 = await pendingRun(empty);
    await orchestrator.handleRunDue({ organizationId: empty.organizationId, projectId: empty.projectId, runId: r1.id });
    expect(await prisma.dailyRun.findUniqueOrThrow({ where: { id: r1.id } })).toMatchObject({
      taskTitle: null,
      taskIntentId: null,
    });

    const fast = await seedProject('fast', 'fast', ['builder']);
    seeds.push(fast);
    await queueTask(fast, 'Not for this run', 1_000);
    const r2 = await pendingRun(fast);
    await orchestrator.handleRunDue({ organizationId: fast.organizationId, projectId: fast.projectId, runId: r2.id });
    expect(await prisma.dailyRun.findUniqueOrThrow({ where: { id: r2.id } })).toMatchObject({
      taskTitle: null,
      taskIntentId: null,
    });
  });
});
