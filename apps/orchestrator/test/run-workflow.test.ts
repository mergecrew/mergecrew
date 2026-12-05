/**
 * Workflow choice per task (handleRunDue): a budget profile's `workflow`
 * picks the workflow the run starts with, from the task the run will
 * take. A careful-graph run on a workflow without a Planner enters the
 * graph at the Coder. Untagged tasks, an empty backlog and plan-only
 * runs keep the first workflow.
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
const TEST_PREFIX = `run-workflow-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));
const events: Array<{ type: string; dailyRunId?: string; payload?: any }> = [];
const eventlog = {
  emit: async (e: { type: string; dailyRunId?: string; payload?: unknown }) => {
    events.push(e);
  },
} as unknown as Eventlog;
const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }) }),
);

interface Seed {
  organizationId: string;
  projectId: string;
  lifecycleId: string;
}

async function seedProject(suffix: string, graphProfile: string): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${suffix}`, name: `Run workflow ${suffix}` },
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
        lifecycle: {
          workflows: [
            { id: 'multi-agent', agents: ['planner', 'coder', 'reviewer'], out: [] },
            { id: 'quick', agents: ['coder', 'reviewer'], out: [] },
          ],
        },
        agents: {},
        budgetProfiles: {
          default: { agents: {}, run: { usd: 10 } },
          quick: { agents: {}, workflow: 'quick' },
        },
      } as any,
    },
  });
  return { organizationId: org.id, projectId: project.id, lifecycleId: lifecycle.id };
}

async function queueTask(s: Seed, body: string, at: number) {
  return prisma.intentInboxItem.create({
    data: {
      organizationId: s.organizationId,
      projectId: s.projectId,
      body,
      status: 'queued',
      createdAt: new Date(at),
    },
  });
}

async function startRun(s: Seed, data: Record<string, unknown> = {}) {
  const run = await prisma.dailyRun.create({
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
  await orchestrator.handleRunDue({
    organizationId: s.organizationId,
    projectId: s.projectId,
    runId: run.id,
    manual: true,
  });
  const after = await prisma.dailyRun.findUniqueOrThrow({ where: { id: run.id } });
  const workflows = await prisma.workflowRun.findMany({
    where: { dailyRunId: run.id },
    select: { id: true, workflowId: true },
  });
  const steps = await prisma.agentStep.findMany({
    where: { workflowRunId: { in: workflows.map((w) => w.id) } },
    select: { agentKind: true, graphNodeKey: true },
  });
  return { run: after, workflowIds: workflows.map((w) => w.workflowId), steps };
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

env.describe('handleRunDue: workflow per budget profile', () => {
  it("starts the profile's workflow and enters the careful graph at the coder", async () => {
    const s = await seedProject('quick', 'careful');
    seeds.push(s);
    const task = await queueTask(s, '[quick] Fix the footer link', 1_000);
    await queueTask(s, 'Later task', 2_000);

    const { run, workflowIds, steps } = await startRun(s);
    expect(workflowIds).toEqual(['quick']);
    expect(steps).toEqual([{ agentKind: 'Coder', graphNodeKey: 'coder' }]);
    expect((run.metadata as any).workflow).toEqual({
      id: 'quick',
      profile: 'quick',
      intentId: task.id,
    });
    expect(run).toMatchObject({ taskTitle: 'Fix the footer link', taskIntentId: task.id });
    const started = events.find((e) => e.type === 'RUN_STARTED' && e.dailyRunId === run.id);
    expect(started?.payload.workflow).toEqual({ id: 'quick', profile: 'quick' });
  });

  it('starts the first workflow (planner first) for an untagged task', async () => {
    const s = await seedProject('untagged', 'careful');
    seeds.push(s);
    await queueTask(s, 'Add a CSV export', 1_000);
    await queueTask(s, '[quick] Later small task', 2_000);

    const { run, workflowIds, steps } = await startRun(s);
    expect(workflowIds).toEqual(['multi-agent']);
    expect(steps).toEqual([{ agentKind: 'Planner', graphNodeKey: 'planner' }]);
    expect((run.metadata as any).workflow).toBeUndefined();
  });

  it('starts the first workflow when nothing is queued, and for plan-only runs', async () => {
    const empty = await seedProject('empty', 'careful');
    seeds.push(empty);
    expect((await startRun(empty)).workflowIds).toEqual(['multi-agent']);

    const planOnly = await seedProject('plan-only', 'careful');
    seeds.push(planOnly);
    await queueTask(planOnly, '[quick] Fix the footer link', 1_000);
    const r = await startRun(planOnly, {
      metadata: { manual: true, runOptions: { planOnly: true } },
    });
    expect(r.workflowIds).toEqual(['multi-agent']);
  });

  it('uses the task a run was started on, and the profile picked in Run now', async () => {
    const s = await seedProject('chosen', 'careful');
    seeds.push(s);
    await queueTask(s, 'Older untagged task', 1_000);
    const chosen = await queueTask(s, '[quick] The one I clicked', 2_000);
    const r1 = await startRun(s, { taskTitle: 'The one I clicked', taskIntentId: chosen.id });
    expect(r1.workflowIds).toEqual(['quick']);
    expect(r1.run.taskIntentId).toBe(chosen.id);

    const s2 = await seedProject('option', 'careful');
    seeds.push(s2);
    await queueTask(s2, 'Untagged task', 1_000);
    const r2 = await startRun(s2, {
      metadata: { manual: true, runOptions: { budgetProfile: 'quick' } },
    });
    expect(r2.workflowIds).toEqual(['quick']);
  });

  it("dispatches the profile workflow's agents on the fast profile", async () => {
    const s = await seedProject('fast', 'fast');
    seeds.push(s);
    await queueTask(s, '[quick] Fix the footer link', 1_000);
    const { workflowIds, steps } = await startRun(s);
    expect(workflowIds).toEqual(['quick']);
    expect(steps.map((st) => st.agentKind).sort()).toEqual(['Coder', 'Reviewer']);
  });
});
