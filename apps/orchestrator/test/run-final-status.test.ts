/**
 * How a run ends. The engine used to mark every run `done` once its
 * last workflow finished, whatever happened to the steps; a failed
 * required step, a declined gate or a step's own budget running out now
 * end the run `failed`, a run a person cancelled stays `cancelled`, and
 * only a run whose steps all succeeded ends `done`. The matching
 * RUN_COMPLETED / RUN_FAILED / RUN_CANCELLED event is emitted once.
 *
 * Drives the orchestrator directly (startWorkflow + onStepReply) on a
 * fast-profile project, like careful-flow.test.ts does for careful.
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
const TEST_PREFIX = `final-status-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));

interface RecordedEvent {
  type: string;
  dailyRunId?: string;
  payload?: Record<string, unknown>;
}
const recorded: RecordedEvent[] = [];
const eventlog = {
  emit: async (e: { type: string; dailyRunId?: string; payload?: any }) => {
    recorded.push({ type: e.type, dailyRunId: e.dailyRunId, payload: e.payload });
  },
} as unknown as Eventlog;

const orchestrator = env.when(
  () =>
    new Orchestrator({
      connection: conn,
      eventlog,
      logger: pino({ level: 'silent' }),
    }),
);

const AGENTS = {
  builder: { kind: 'Coder' },
  checker: { kind: 'Reviewer' },
};

interface Seed {
  organizationId: string;
  projectId: string;
  runId: string;
}

async function seedRun(
  suffix: string,
  workflows: Array<{ id: string; agents: string[]; out: string[] }>,
): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${suffix}`, name: `Final Status ${suffix}` },
  });
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id]
    .filter(Boolean)
    .join(',');
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P', graphProfile: 'fast' },
  });
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: { lifecycle: { workflows }, agents: AGENTS } as any,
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
  return { organizationId: org.id, projectId: project.id, runId: run.id };
}

type Outcome = Parameters<Orchestrator['onStepReply']>[0]['outcome'];

async function reply(seed: Seed, workflowRunId: string, stepId: string, outcome: Outcome) {
  await orchestrator.onStepReply({
    organizationId: seed.organizationId,
    projectId: seed.projectId,
    runId: seed.runId,
    workflowRunId,
    stepId,
    credentialGeneration: await dispatchGenerationOf(prisma, stepId),
    outcome,
  });
}

async function stepsOf(workflowRunId: string) {
  const rows = await prisma.agentStep.findMany({ where: { workflowRunId } });
  const byRef = (ref: string) => rows.find((r) => (r.input as { agentRef?: string }).agentRef === ref)!;
  return { builder: byRef('builder'), checker: byRef('checker') };
}

const runEvents = (seed: Seed) =>
  recorded.filter(
    (e) => e.dailyRunId === seed.runId && ['RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED'].includes(e.type),
  );

async function cleanupOrg(organizationId: string) {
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
    const q = new Queue(name, { connection: conn });
    await q.obliterate({ force: true }).catch(() => {});
    await q.close();
  }
});

afterAll(async () => {
  if (!env.ready) return;
  for (const s of seeds) await cleanupOrg(s.organizationId).catch(() => {});
  await prisma.$disconnect();
  await conn.quit();
});

const ONE_WORKFLOW = [{ id: 'wf', agents: ['builder', 'checker'], out: [] }];

env.describe('run final status', () => {
  it('is done when every step succeeded', async () => {
    const seed = await seedRun('ok', ONE_WORKFLOW);
    seeds.push(seed);
    const wfr = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'wf');
    const { builder, checker } = await stepsOf(wfr);
    await reply(seed, wfr, builder.id, { kind: 'completed' });
    // One step still in flight: nothing ends yet.
    expect((await prisma.dailyRun.findUnique({ where: { id: seed.runId } }))?.status).toBe('running');
    await reply(seed, wfr, checker.id, { kind: 'completed' });

    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('done');
    expect(run?.finishedAt).not.toBeNull();
    expect((await prisma.workflowRun.findUnique({ where: { id: wfr } }))?.status).toBe('done');
    expect(runEvents(seed).map((e) => e.type)).toEqual(['RUN_COMPLETED']);
  });

  it('is failed when a required step failed, with the reason on the run', async () => {
    const seed = await seedRun('failed', ONE_WORKFLOW);
    seeds.push(seed);
    const wfr = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'wf');
    const { builder, checker } = await stepsOf(wfr);
    await reply(seed, wfr, builder.id, { kind: 'failed', reason: 'clone_failed' });
    await reply(seed, wfr, checker.id, { kind: 'completed' });

    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('failed');
    expect(run?.finishedAt).not.toBeNull();
    expect(run?.metadata).toMatchObject({ failureReason: 'clone_failed', failedStepId: builder.id });
    expect((await prisma.workflowRun.findUnique({ where: { id: wfr } }))?.status).toBe('failed');
    const events = runEvents(seed);
    expect(events.map((e) => e.type)).toEqual(['RUN_FAILED']);
    expect(events[0]!.payload).toEqual({ reason: 'clone_failed' });
    const wfDone = recorded.find((e) => e.dailyRunId === seed.runId && e.type === 'WORKFLOW_COMPLETED');
    expect(wfDone?.payload).toMatchObject({ status: 'failed', failedStepId: builder.id, reason: 'clone_failed' });
  });

  it('is failed when a gate was declined', async () => {
    const seed = await seedRun('gate', ONE_WORKFLOW);
    seeds.push(seed);
    const wfr = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'wf');
    const { builder, checker } = await stepsOf(wfr);
    await reply(seed, wfr, builder.id, { kind: 'completed' });
    await reply(seed, wfr, checker.id, { kind: 'gated_reject', reason: 'operator declined' });
    expect((await prisma.dailyRun.findUnique({ where: { id: seed.runId } }))?.status).toBe('failed');
  });

  it('stays cancelled when a person cancelled it and the last step stops afterwards', async () => {
    const seed = await seedRun('cancel', ONE_WORKFLOW);
    seeds.push(seed);
    const wfr = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'wf');
    const { builder, checker } = await stepsOf(wfr);
    await reply(seed, wfr, builder.id, { kind: 'completed' });
    // What RunService.cancel does: flip the run, emit RUN_CANCELLED.
    await prisma.dailyRun.update({
      where: { id: seed.runId },
      data: { status: 'cancelled', finishedAt: new Date() },
    });
    await reply(seed, wfr, checker.id, { kind: 'cancelled' });

    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('cancelled');
    expect((await prisma.workflowRun.findUnique({ where: { id: wfr } }))?.status).toBe('cancelled');
    // RunService.cancel already emitted RUN_CANCELLED; the engine adds nothing.
    expect(runEvents(seed)).toEqual([]);
  });

  it('a cancelled run does not start the next workflow', async () => {
    const seed = await seedRun('cancel-chain', [
      { id: 'first', agents: ['builder'], out: ['second'] },
      { id: 'second', agents: ['checker'], out: [] },
    ]);
    seeds.push(seed);
    const wfr = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'first');
    const step = await prisma.agentStep.findFirstOrThrow({ where: { workflowRunId: wfr } });
    await prisma.dailyRun.update({ where: { id: seed.runId }, data: { status: 'cancelled' } });
    await reply(seed, wfr, step.id, { kind: 'completed' });
    expect(await prisma.workflowRun.count({ where: { dailyRunId: seed.runId } })).toBe(1);
    expect((await prisma.dailyRun.findUnique({ where: { id: seed.runId } }))?.status).toBe('cancelled');
  });

  it('a failure in an earlier workflow still fails the run after the next one succeeds', async () => {
    const seed = await seedRun('chain', [
      { id: 'first', agents: ['builder'], out: ['second'] },
      { id: 'second', agents: ['checker'], out: [] },
    ]);
    seeds.push(seed);
    const first = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'first');
    const b = await prisma.agentStep.findFirstOrThrow({ where: { workflowRunId: first } });
    await reply(seed, first, b.id, { kind: 'failed', reason: 'runner_threw: boom' });
    // The next workflow still starts (unchanged), and the run isn't over yet.
    const second = await prisma.workflowRun.findFirstOrThrow({
      where: { dailyRunId: seed.runId, workflowId: 'second' },
    });
    expect((await prisma.dailyRun.findUnique({ where: { id: seed.runId } }))?.status).toBe('running');
    const c = await prisma.agentStep.findFirstOrThrow({ where: { workflowRunId: second.id } });
    await reply(seed, second.id, c.id, { kind: 'completed' });

    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('failed');
    expect(run?.metadata).toMatchObject({ failureReason: 'runner_threw: boom' });
    expect(runEvents(seed).map((e) => e.type)).toEqual(['RUN_FAILED']);
  });

  it('a duplicate reply for the last step ends the run once', async () => {
    const seed = await seedRun('dup', [{ id: 'wf', agents: ['builder'], out: [] }]);
    seeds.push(seed);
    const wfr = await orchestrator.startWorkflow(seed.organizationId, seed.projectId, seed.runId, 'wf');
    const step = await prisma.agentStep.findFirstOrThrow({ where: { workflowRunId: wfr } });
    await Promise.all([
      reply(seed, wfr, step.id, { kind: 'completed' }),
      reply(seed, wfr, step.id, { kind: 'completed' }),
    ]);
    expect((await prisma.dailyRun.findUnique({ where: { id: seed.runId } }))?.status).toBe('done');
    expect(runEvents(seed).map((e) => e.type)).toEqual(['RUN_COMPLETED']);
  });
});
