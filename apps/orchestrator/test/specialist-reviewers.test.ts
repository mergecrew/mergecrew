/**
 * Orchestrator tests for specialist reviewers (conditional agents) and
 * the whole-run budget cap (budget profiles), on the careful graph.
 *
 * Like careful-flow.test.ts we drive `startWorkflow` / `onStepReply`
 * directly and play the runner's part by persisting step outputs. A
 * runWhen-skipped specialist is what the runner writes for one:
 * `{ skipped: true, verdict: 'approve', … }` and a `completed` reply.
 *
 * What this covers:
 *   - after the graph reviewer approves, each specialist runs in order
 *   - a skipped specialist counts as an approval and the chain moves on
 *   - a specialist's request_changes goes back to the coder, then the
 *     whole review chain runs again on the new diff
 *   - specialists share the reviewer → coder loop cap
 *   - the run completes only once every reviewer approved
 *   - a `run_budget_exhausted` step fails the run without advancing;
 *     a step's own budget running out keeps the old behavior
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
const TEST_PREFIX = `specialist-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));

interface RecordedEvent {
  type: string;
  payload?: Record<string, unknown>;
}
const recorded: RecordedEvent[] = [];
const eventlog = {
  emit: async (e: { type: string; payload?: any }) => {
    recorded.push({ type: e.type, payload: e.payload });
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

const LIFECYCLE = {
  version: 1,
  lifecycle: {
    workflows: [
      {
        id: 'multi-agent',
        agents: ['planner', 'coder', 'reviewer', 'security-reviewer', 'source-checker'],
        out: [],
      },
    ],
  },
  agents: {
    'security-reviewer': {
      kind: 'Reviewer',
      runWhen: { changedPaths: ['src/auth/session.ts', 'src/auth/login.ts'] },
    },
    'source-checker': { kind: 'Reviewer', runWhen: { changedPaths: ['docs/specs/**'] } },
  },
  budgetProfiles: { research: { run: { usd: 4 } } },
};

interface Seed {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
}

async function seedRun(suffix: string): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${suffix}`, name: `Specialist Test ${suffix}` },
  });
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id]
    .filter(Boolean)
    .join(',');
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P', graphProfile: 'careful' },
  });
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: LIFECYCLE as any,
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
  const seed = { organizationId: org.id, projectId: project.id, runId: run.id, workflowRunId: '' };
  seed.workflowRunId = await orchestrator.startWorkflow(org.id, project.id, run.id, 'multi-agent');
  return seed;
}

async function pending(seed: Seed) {
  const rows = await prisma.agentStep.findMany({ where: { workflowRunId: seed.workflowRunId, status: 'pending' } });
  expect(rows.length, 'one step in flight at a time').toBeLessThanOrEqual(1);
  const step = rows[0];
  return step ? { ...step, agentRef: (step.input as { agentRef?: string }).agentRef } : null;
}

async function complete(seed: Seed, stepId: string, output: unknown) {
  await prisma.agentStep.update({ where: { id: stepId }, data: { output: output as any } });
  await orchestrator.onStepReply({
    organizationId: seed.organizationId,
    projectId: seed.projectId,
    runId: seed.runId,
    workflowRunId: seed.workflowRunId,
    stepId,
    credentialGeneration: await dispatchGenerationOf(prisma, stepId),
    outcome: { kind: 'completed', output: 'raw final text' },
  });
}

const APPROVE = { verdict: 'approve', reasoning: 'ok', requestedChanges: [] };
const SKIPPED = {
  skipped: true,
  skipReason: 'none of the 2 changed path(s) match runWhen.changedPaths',
  verdict: 'approve',
  reasoning: 'Skipped.',
  requestedChanges: [],
};
const REJECT = {
  verdict: 'request_changes',
  reasoning: 'the session token is logged in plain text',
  requestedChanges: ['redact the token before logging'],
};

/** planner → coder → reviewer(approve); returns the next pending step. */
async function throughMainReviewer(seed: Seed) {
  let step = await pending(seed);
  expect(step?.agentRef).toBe('planner');
  await complete(seed, step!.id, { planMarkdown: '## Plan' });
  step = await pending(seed);
  expect(step?.agentRef).toBe('coder');
  await complete(seed, step!.id, null);
  step = await pending(seed);
  expect(step?.agentRef).toBe('reviewer');
  await complete(seed, step!.id, APPROVE);
  return pending(seed);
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

env.describe('specialist reviewers', () => {
  it('run in order after the reviewer approves; a skipped one counts as approval', async () => {
    const seed = await seedRun('order');
    seeds.push(seed);

    let step = await throughMainReviewer(seed);
    // Dispatched like the graph reviewer: same node key, own agentRef.
    expect(step?.agentRef).toBe('security-reviewer');
    expect(step?.agentKind).toBe('Reviewer');
    expect(step?.graphNodeKey).toBe('reviewer');
    await complete(seed, step!.id, SKIPPED);

    step = await pending(seed);
    expect(step?.agentRef).toBe('source-checker');
    await complete(seed, step!.id, APPROVE);

    expect(await pending(seed)).toBeNull();
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('done');
    const steps = await prisma.agentStep.findMany({ where: { workflowRunId: seed.workflowRunId } });
    expect(steps.map((s) => (s.input as { agentRef: string }).agentRef).sort()).toEqual(
      ['coder', 'security-reviewer', 'planner', 'reviewer', 'source-checker'].sort(),
    );
    expect(steps.every((s) => s.status === 'done')).toBe(true);
  });

  it('a specialist rejection goes back to the coder, then every reviewer reviews again', async () => {
    const seed = await seedRun('rework');
    seeds.push(seed);

    let step = await throughMainReviewer(seed);
    expect(step?.agentRef).toBe('security-reviewer');
    await complete(seed, step!.id, REJECT);

    step = await pending(seed);
    expect(step?.agentRef, 'request_changes routes to the coder').toBe('coder');
    expect(step?.graphNodeKey).toBe('coder');
    await complete(seed, step!.id, null);

    // The reworked diff goes through the whole chain again.
    step = await pending(seed);
    expect(step?.agentRef).toBe('reviewer');
    await complete(seed, step!.id, APPROVE);
    step = await pending(seed);
    expect(step?.agentRef).toBe('security-reviewer');
    await complete(seed, step!.id, APPROVE);
    step = await pending(seed);
    expect(step?.agentRef).toBe('source-checker');
    await complete(seed, step!.id, SKIPPED);

    expect(await pending(seed)).toBeNull();
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('done');
    const coders = await prisma.agentStep.count({ where: { workflowRunId: seed.workflowRunId, agentKind: 'Coder' } });
    expect(coders).toBe(2);
  });

  it('specialist rejections share the reviewer → coder loop cap', async () => {
    const seed = await seedRun('cap');
    seeds.push(seed);
    recorded.length = 0;

    let step = await pending(seed);
    await complete(seed, step!.id, { planMarkdown: '## Plan' });
    for (let round = 1; round <= 3; round++) {
      step = await pending(seed);
      expect(step?.agentRef, `round ${round}`).toBe('coder');
      await complete(seed, step!.id, null);
      step = await pending(seed);
      expect(step?.agentRef).toBe('reviewer');
      await complete(seed, step!.id, APPROVE);
      step = await pending(seed);
      expect(step?.agentRef).toBe('security-reviewer');
      await complete(seed, step!.id, REJECT);
    }

    // The third specialist rejection hits REVIEW_LOOP_CAP (3 coder rounds).
    expect(await pending(seed)).toBeNull();
    const exhausted = recorded.find((e) => e.type === 'REVIEW_LOOP_EXHAUSTED');
    expect(exhausted?.payload?.coderRounds).toBe(3);
    expect(exhausted?.payload?.lastReviewerRequestedChanges).toEqual(['redact the token before logging']);
    // source-checker never ran: the chain stopped at the rejection.
    const sc = await prisma.agentStep.count({
      where: { workflowRunId: seed.workflowRunId, input: { path: ['agentRef'], equals: 'source-checker' } },
    });
    expect(sc).toBe(0);
  });

  it('without specialists in the workflow the careful flow is unchanged', async () => {
    const seed = await seedRun('plain');
    seeds.push(seed);
    await prisma.lifecycle.updateMany({
      where: { organizationId: seed.organizationId },
      data: {
        parsed: {
          ...LIFECYCLE,
          lifecycle: { workflows: [{ id: 'multi-agent', agents: ['planner', 'coder', 'reviewer'], out: [] }] },
        } as any,
      },
    });
    expect(await throughMainReviewer(seed)).toBeNull();
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('done');
  });
});

env.describe('whole-run budget cap', () => {
  it('a run_budget_exhausted step fails the run and dispatches nothing else', async () => {
    const seed = await seedRun('runcap');
    seeds.push(seed);
    recorded.length = 0;

    let step = await pending(seed);
    await complete(seed, step!.id, { planMarkdown: '## Plan' });
    step = await pending(seed);
    expect(step?.agentRef).toBe('coder');
    const reason = 'run_budget_exhausted: run spent $4.02 of $4.00 (budget profile "research")';
    await orchestrator.onStepReply({
      organizationId: seed.organizationId,
      projectId: seed.projectId,
      runId: seed.runId,
      workflowRunId: seed.workflowRunId,
      stepId: step!.id,
      credentialGeneration: await dispatchGenerationOf(prisma, step!.id),
      outcome: { kind: 'budget_exhausted', reason },
    });

    expect(await pending(seed)).toBeNull();
    const coder = await prisma.agentStep.findUnique({ where: { id: step!.id } });
    expect(coder?.status).toBe('failed');
    expect(coder?.failureReason).toBe(reason);
    const wfr = await prisma.workflowRun.findUnique({ where: { id: seed.workflowRunId } });
    expect(wfr?.status).toBe('failed');
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('failed');
    expect(run?.finishedAt).not.toBeNull();
    expect(run?.metadata).toMatchObject({ failureReason: 'run_budget_exhausted', failureDetail: reason });
    expect(recorded.find((e) => e.type === 'RUN_FAILED')?.payload).toEqual({
      reason: 'run_budget_exhausted',
      detail: reason,
    });
    expect(recorded.some((e) => e.type === 'RUN_COMPLETED')).toBe(false);
  });

  it("a step's own budget running out ends the chain and fails the run", async () => {
    const seed = await seedRun('stepcap');
    seeds.push(seed);
    recorded.length = 0;
    let step = await pending(seed);
    await complete(seed, step!.id, { planMarkdown: '## Plan' });
    step = await pending(seed);
    await orchestrator.onStepReply({
      organizationId: seed.organizationId,
      projectId: seed.projectId,
      runId: seed.runId,
      workflowRunId: seed.workflowRunId,
      stepId: step!.id,
      credentialGeneration: await dispatchGenerationOf(prisma, step!.id),
      outcome: { kind: 'budget_exhausted', reason: 'usd' },
    });
    expect(await pending(seed)).toBeNull();
    const wfr = await prisma.workflowRun.findUnique({ where: { id: seed.workflowRunId } });
    expect(wfr?.status).toBe('failed');
    const run = await prisma.dailyRun.findUnique({ where: { id: seed.runId } });
    expect(run?.status).toBe('failed');
    expect(run?.finishedAt).not.toBeNull();
    expect(run?.metadata).toMatchObject({ failureReason: 'usd', failedStepId: step!.id });
    expect(recorded.find((e) => e.type === 'RUN_FAILED')?.payload).toEqual({ reason: 'usd' });
    expect(recorded.some((e) => e.type === 'RUN_COMPLETED')).toBe(false);
  });
});
