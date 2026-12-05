/**
 * Backlog mode ends the run after the Planner (orchestrator side).
 *
 * The runner records `{ mode: 'backlog', issues }` on a Planner / PM step
 * that filed issues instead of planning code. Like discovery mode, the
 * chain stops there: no Coder or Reviewer is dispatched, and the run
 * finishes as done. Covered for the careful graph and for a lifecycle
 * without a graph (fast), whose next workflow must not start. Driven
 * like careful-flow.test.ts: no agent loop, steps completed by hand.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import { Orchestrator } from '../src/orchestrator.js';
import type { Eventlog } from '@mergecrew/eventlog';
import { integrationEnv } from './integration-env.js';
import { dispatchGenerationOf } from './dispatch-generation.js';

const env = integrationEnv({ db: true, redis: true });

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const TEST_PREFIX = `backlog-mode-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));

const eventlog = { emit: async () => {} } as unknown as Eventlog;

const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }) }),
);

interface Seed {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
}

const BACKLOG_OUTPUT = {
  mode: 'backlog',
  issues: [{ id: '41', title: 'Add CSV export', url: 'https://github.com/acme/shop/issues/41' }],
  markdown: '- #41 Add CSV export',
};

async function seedRun(slugSuffix: string, graphProfile: 'careful' | 'fast'): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${slugSuffix}`, name: `Backlog Test ${slugSuffix}` },
  });
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id]
    .filter(Boolean)
    .join(',');
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P', graphProfile },
  });
  // Fast: a plan workflow whose `out` starts a build workflow.
  const parsed =
    graphProfile === 'careful'
      ? { lifecycle: { workflows: [{ id: 'wf-1', agents: [], out: [] }] }, agents: {} }
      : {
          lifecycle: {
            workflows: [
              { id: 'wf-1', agents: ['planner'], out: ['wf-2'] },
              { id: 'wf-2', agents: ['coder'], out: [] },
            ],
          },
          agents: {
            planner: { kind: 'Planner', skills: [] },
            coder: { kind: 'Coder', skills: [] },
          },
        };
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: parsed as any,
    },
  });
  const run = await prisma.dailyRun.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      lifecycleId: lifecycle.id,
      scheduledAt: new Date(),
      status: 'running',
    },
  });
  return { organizationId: org.id, projectId: project.id, runId: run.id, workflowRunId: '' };
}

async function completeStep(seed: Seed, stepId: string, output: unknown) {
  await prisma.agentStep.update({ where: { id: stepId }, data: { output: output as any } });
  await orchestrator.onStepReply({
    organizationId: seed.organizationId,
    projectId: seed.projectId,
    runId: seed.runId,
    workflowRunId: seed.workflowRunId,
    stepId,
    credentialGeneration: await dispatchGenerationOf(prisma, stepId),
    outcome: { kind: 'completed', output: '- #41 Add CSV export' },
  });
}

async function cleanupOrg(organizationId: string) {
  await prisma.runPause.deleteMany({ where: { organizationId } });
  await prisma.agentStep.deleteMany({ where: { organizationId } });
  await prisma.workflowRun.deleteMany({ where: { organizationId } });
  await prisma.dailyRun.deleteMany({ where: { organizationId } });
  await prisma.lifecycle.deleteMany({ where: { organizationId } });
  await prisma.project.deleteMany({ where: { organizationId } });
  await prisma.runnerProfile.deleteMany({ where: { organizationId } });
  await prisma.organization.delete({ where: { id: organizationId } });
}

const seeds: Seed[] = [];

beforeAll(async () => {
  if (!env.ready) return;
  for (const name of ['runner.step.instance', 'runner.step'] as const) {
    const runner = new Queue(name, { connection: conn });
    await runner.obliterate({ force: true }).catch(() => {});
    await runner.close();
  }
});

afterAll(async () => {
  if (!env.ready) return;
  for (const s of seeds) await cleanupOrg(s.organizationId).catch(() => {});
  await prisma.$disconnect();
  await conn.quit();
});

env.describe('backlog mode ends the chain after the planner', () => {
  it('careful graph: no coder or reviewer, the run finishes done', async () => {
    const seed = await seedRun('careful', 'careful');
    seeds.push(seed);
    seed.workflowRunId = await orchestrator.startWorkflow(
      seed.organizationId,
      seed.projectId,
      seed.runId,
      'wf-1',
    );

    const planner = await prisma.agentStep.findFirst({
      where: { workflowRunId: seed.workflowRunId, status: 'pending' },
    });
    expect(planner?.agentKind).toBe('Planner');
    await completeStep(seed, planner!.id, BACKLOG_OUTPUT);

    const steps = await prisma.agentStep.findMany({ where: { workflowRunId: seed.workflowRunId } });
    expect(steps.map((s) => s.agentKind)).toEqual(['Planner']);
    const after = await prisma.agentStep.findUnique({ where: { id: planner!.id } });
    expect(after?.output).toEqual(BACKLOG_OUTPUT);
    const wfr = await prisma.workflowRun.findUnique({ where: { id: seed.workflowRunId } });
    expect(wfr?.status).toBe('done');
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('done');
  });

  it("lifecycle without a graph: the next workflow doesn't start, the run finishes done", async () => {
    const seed = await seedRun('fast', 'fast');
    seeds.push(seed);
    seed.workflowRunId = await orchestrator.startWorkflow(
      seed.organizationId,
      seed.projectId,
      seed.runId,
      'wf-1',
    );

    const planner = await prisma.agentStep.findFirst({
      where: { workflowRunId: seed.workflowRunId, status: 'pending' },
    });
    expect(planner?.agentKind).toBe('Planner');
    await completeStep(seed, planner!.id, BACKLOG_OUTPUT);

    const workflows = await prisma.workflowRun.findMany({ where: { dailyRunId: seed.runId } });
    expect(workflows.map((w) => [w.workflowId, w.status])).toEqual([['wf-1', 'done']]);
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('done');
  });

  it('a normal plan still moves on to the coder (control)', async () => {
    const seed = await seedRun('control', 'careful');
    seeds.push(seed);
    seed.workflowRunId = await orchestrator.startWorkflow(
      seed.organizationId,
      seed.projectId,
      seed.runId,
      'wf-1',
    );
    const planner = await prisma.agentStep.findFirst({
      where: { workflowRunId: seed.workflowRunId, status: 'pending' },
    });
    await completeStep(seed, planner!.id, { planMarkdown: '## Plan' });
    const next = await prisma.agentStep.findFirst({
      where: { workflowRunId: seed.workflowRunId, status: 'pending' },
    });
    expect(next?.agentKind).toBe('Coder');
  });
});
