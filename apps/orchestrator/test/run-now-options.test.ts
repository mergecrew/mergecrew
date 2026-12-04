/**
 * "Run now" options in the engine:
 *
 *   - hard USD cap: a step stopped by the run's cap fails the run with
 *     "budget cap reached", and a late reply doesn't change that;
 *   - plan-only: the run ends after its Planner / PM finishes (graph and
 *     workflow lifecycles alike) and the task goes back to the queue;
 *   - batches: runs started together run one after another; a cancelled
 *     run or a pause stops the rest; a run whose picked task is gone is
 *     skipped without spending anything.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import { RUN_BUDGET_EXHAUSTED } from '@mergecrew/domain';
import { Orchestrator } from '../src/orchestrator.js';
import type { Eventlog } from '@mergecrew/eventlog';
import { integrationEnv } from './integration-env.js';
import { dispatchGenerationOf } from './dispatch-generation.js';

const env = integrationEnv({ db: true, redis: true });

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const PREFIX = `run-now-options-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));
const runDue = env.when(() => new Queue('run.due', { connection: conn }));

const recorded: Array<{ type: string; dailyRunId?: string; payload?: Record<string, unknown> }> = [];
const eventlog = {
  emit: async (e: { type: string; dailyRunId?: string; payload?: any }) => {
    recorded.push({ type: e.type, dailyRunId: e.dailyRunId, payload: e.payload });
  },
} as unknown as Eventlog;

const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }) }),
);

const AGENTS = {
  planner: { kind: 'Planner' },
  builder: { kind: 'Coder' },
  checker: { kind: 'Reviewer' },
};

interface Seed {
  organizationId: string;
  projectId: string;
  lifecycleId: string;
  runId: string;
}
const orgIds: string[] = [];

async function seed(
  suffix: string,
  opts: {
    workflows?: Array<{ id: string; agents: string[]; out: string[] }>;
    graphProfile?: string;
    metadata?: Record<string, unknown>;
    status?: 'running' | 'pending';
    projectPaused?: boolean;
  } = {},
): Promise<Seed> {
  const org = await prisma.organization.create({ data: { slug: `${PREFIX}-${suffix}`, name: suffix } });
  orgIds.push(org.id);
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id].filter(Boolean).join(',');
  const project = await prisma.project.create({
    data: {
      organizationId: org.id,
      slug: 'p',
      name: 'P',
      graphProfile: opts.graphProfile ?? 'fast',
      ...(opts.projectPaused ? { runsPausedAt: new Date() } : {}),
    },
  });
  const lc = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: {
        lifecycle: { workflows: opts.workflows ?? [{ id: 'wf', agents: ['builder', 'checker'], out: [] }] },
        agents: AGENTS,
      } as any,
    },
  });
  const run = await addRun({ organizationId: org.id, projectId: project.id, lifecycleId: lc.id }, opts);
  return { organizationId: org.id, projectId: project.id, lifecycleId: lc.id, runId: run.id };
}

async function addRun(
  s: { organizationId: string; projectId: string; lifecycleId: string },
  opts: { metadata?: Record<string, unknown>; status?: 'running' | 'pending'; taskIntentId?: string; at?: Date } = {},
) {
  const status = opts.status ?? 'running';
  return prisma.dailyRun.create({
    data: {
      organizationId: s.organizationId,
      projectId: s.projectId,
      lifecycleId: s.lifecycleId,
      scheduledAt: opts.at ?? new Date(),
      ...(status === 'running' ? { startedAt: new Date() } : {}),
      status,
      metadata: (opts.metadata ?? { manual: true }) as any,
      ...(opts.taskIntentId ? { taskIntentId: opts.taskIntentId } : {}),
    },
  });
}

async function task(s: Seed, body: string, extra: Record<string, unknown> = {}) {
  return prisma.intentInboxItem.create({
    data: { organizationId: s.organizationId, projectId: s.projectId, body, ...extra },
  });
}

type Outcome = Parameters<Orchestrator['onStepReply']>[0]['outcome'];
async function reply(s: Seed, workflowRunId: string, stepId: string, outcome: Outcome, runId = s.runId) {
  await orchestrator.onStepReply({
    organizationId: s.organizationId,
    projectId: s.projectId,
    runId,
    workflowRunId,
    stepId,
    credentialGeneration: await dispatchGenerationOf(prisma, stepId),
    outcome,
  });
}

async function stepByRef(workflowRunId: string, ref: string) {
  const rows = await prisma.agentStep.findMany({ where: { workflowRunId } });
  return rows.find((r) => (r.input as { agentRef?: string }).agentRef === ref)!;
}

const runStatus = async (id: string) => (await prisma.dailyRun.findUnique({ where: { id } }))?.status;
const batchJob = (runId: string) => runDue.getJob(`batch-run-${runId}`);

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
  for (const id of orgIds) {
    await prisma.intentInboxItem.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.llmInvocation.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.llmProvider.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.agentStep.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.runnerProfile.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.organization.delete({ where: { id } }).catch(() => {});
  }
  await runDue.close();
  await prisma.$disconnect();
  await conn.quit();
});

env.describe('hard run cap', () => {
  it('fails the run with "budget cap reached" and stops dispatching', async () => {
    const s = await seed('cap', {
      workflows: [
        { id: 'wf', agents: ['builder', 'checker'], out: ['after'] },
        { id: 'after', agents: ['checker'], out: [] },
      ],
      metadata: { manual: true, runOptions: { usdCap: 1 } },
    });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'wf');
    const builder = await stepByRef(wfr, 'builder');
    const checker = await stepByRef(wfr, 'checker');
    const reason = `${RUN_BUDGET_EXHAUSTED}: budget cap reached, run spent $1.02 of $1.00 (run cap $1.00)`;
    await reply(s, wfr, builder.id, { kind: 'budget_exhausted', reason });

    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.status).toBe('failed');
    expect(run?.metadata).toMatchObject({ failureReason: RUN_BUDGET_EXHAUSTED, failureDetail: reason });
    expect(String((run?.metadata as { failureDetail?: string }).failureDetail)).toContain('budget cap reached');

    // The parallel step stopping afterwards doesn't revive the run or
    // start the next workflow.
    await reply(s, wfr, checker.id, { kind: 'completed' });
    expect(await runStatus(s.runId)).toBe('failed');
    expect(await prisma.workflowRun.count({ where: { dailyRunId: s.runId } })).toBe(1);
    const ends = recorded.filter((e) => e.dailyRunId === s.runId && e.type.startsWith('RUN_'));
    expect(ends.map((e) => e.type)).toEqual(['RUN_FAILED']);
  });
});

env.describe('plan-only', () => {
  it('ends a workflow lifecycle after the planning workflow and requeues the task', async () => {
    const s = await seed('plan-fast', {
      workflows: [
        { id: 'plan', agents: ['planner'], out: ['build'] },
        { id: 'build', agents: ['builder'], out: [] },
      ],
      metadata: { manual: true, runOptions: { planOnly: true } },
    });
    const t = await task(s, 'Add a health endpoint', { status: 'picked_up', pickedUpRunId: s.runId });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'plan');
    const planner = await stepByRef(wfr, 'planner');
    await reply(s, wfr, planner.id, { kind: 'completed' });

    expect(await runStatus(s.runId)).toBe('done');
    expect(await prisma.workflowRun.count({ where: { dailyRunId: s.runId } })).toBe(1);
    const after = await prisma.intentInboxItem.findUnique({ where: { id: t.id } });
    expect(after).toMatchObject({ status: 'queued', pickedUpRunId: null });
  });

  it('a full run on the same lifecycle goes on to build', async () => {
    const s = await seed('plan-fast-full', {
      workflows: [
        { id: 'plan', agents: ['planner'], out: ['build'] },
        { id: 'build', agents: ['builder'], out: [] },
      ],
    });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'plan');
    await reply(s, wfr, (await stepByRef(wfr, 'planner')).id, { kind: 'completed' });
    expect(await prisma.workflowRun.count({ where: { dailyRunId: s.runId } })).toBe(2);
    expect(await runStatus(s.runId)).toBe('running');
  });

  it('stops a careful graph after the planner', async () => {
    const s = await seed('plan-careful', {
      graphProfile: 'careful',
      workflows: [{ id: 'wf', agents: [], out: [] }],
      metadata: { manual: true, runOptions: { planOnly: true } },
    });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'wf');
    const planner = await prisma.agentStep.findFirstOrThrow({ where: { workflowRunId: wfr } });
    expect(planner.agentKind).toBe('Planner');
    await reply(s, wfr, planner.id, { kind: 'completed' });
    expect(await prisma.agentStep.count({ where: { workflowRunId: wfr } })).toBe(1);
    expect(await runStatus(s.runId)).toBe('done');
  });
});

env.describe('batches', () => {
  it('starts the next run when one ends, and only one at a time', async () => {
    const batch = { id: `b-${Date.now()}`, total: 3 };
    const s = await seed('batch', {
      workflows: [{ id: 'wf', agents: ['builder'], out: [] }],
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 1 } },
    });
    const t0 = Date.now();
    const second = await addRun(s, {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 2 } },
      at: new Date(t0 + 1),
    });
    const third = await addRun(s, {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 3 } },
      at: new Date(t0 + 2),
    });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'wf');
    const step = await stepByRef(wfr, 'builder');
    await reply(s, wfr, step.id, { kind: 'failed', reason: 'clone_failed' });
    expect(await runStatus(s.runId)).toBe('failed');
    expect((await batchJob(second.id))?.data).toMatchObject({ runId: second.id, projectId: s.projectId });
    expect(await batchJob(third.id)).toBeUndefined();

    // The second run is going: a repeated hand-off from the first run
    // doesn't start the third next to it.
    await prisma.dailyRun.update({ where: { id: second.id }, data: { status: 'running', startedAt: new Date() } });
    await reply(s, wfr, step.id, { kind: 'failed', reason: 'clone_failed' });
    expect(await batchJob(third.id)).toBeUndefined();
  });

  it('a cancelled run cancels the runs still waiting', async () => {
    const batch = { id: `bc-${Date.now()}`, total: 2 };
    const s = await seed('batch-cancel', {
      workflows: [{ id: 'wf', agents: ['builder'], out: [] }],
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 1 } },
    });
    const second = await addRun(s, {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 2 } },
    });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'wf');
    await prisma.dailyRun.update({ where: { id: s.runId }, data: { status: 'cancelled', finishedAt: new Date() } });
    await reply(s, wfr, (await stepByRef(wfr, 'builder')).id, { kind: 'cancelled' });
    const after = await prisma.dailyRun.findUnique({ where: { id: second.id } });
    expect(after?.status).toBe('cancelled');
    expect(after?.metadata).toMatchObject({ cancelReason: 'batch_cancelled' });
    expect(await batchJob(second.id)).toBeUndefined();
  });

  it('skips a run whose picked task is gone and moves on', async () => {
    const batch = { id: `bt-${Date.now()}`, total: 2 };
    const s = await seed('batch-task', {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 1 } },
    });
    const gone = await task(s, 'Cancelled before its turn', { status: 'cancelled' });
    await prisma.dailyRun.update({ where: { id: s.runId }, data: { taskIntentId: gone.id } });
    const second = await addRun(s, {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 2 } },
      at: new Date(Date.now() + 5),
    });

    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId, runId: s.runId, manual: true });
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.status).toBe('cancelled');
    expect(run?.metadata).toMatchObject({ cancelReason: 'task_unavailable' });
    expect(await prisma.workflowRun.count({ where: { dailyRunId: s.runId } })).toBe(0);
    expect((await batchJob(second.id))?.data).toMatchObject({ runId: second.id });
  });

  it('a pause cancels the whole batch', async () => {
    const batch = { id: `bp-${Date.now()}`, total: 2 };
    const s = await seed('batch-pause', {
      status: 'pending',
      projectPaused: true,
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 1 } },
    });
    const second = await addRun(s, {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 2 } },
    });
    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId, runId: s.runId, manual: true });
    expect(await runStatus(s.runId)).toBe('cancelled');
    const after = await prisma.dailyRun.findUnique({ where: { id: second.id } });
    expect(after?.status).toBe('cancelled');
    expect(after?.metadata).toMatchObject({ cancelReason: 'paused' });
  });
});

env.describe('org monthly spend limit (#888)', () => {
  async function spend(s: Seed, usd: number) {
    const provider = await prisma.llmProvider.create({
      data: { organizationId: s.organizationId, kind: 'anthropic', label: 'test' },
    });
    await prisma.llmInvocation.create({
      data: {
        organizationId: s.organizationId,
        projectId: s.projectId,
        providerId: provider.id,
        modelId: 'claude-sonnet-5',
        inputTokens: 1,
        outputTokens: 1,
        latencyMs: 1,
        usdEstimate: usd,
      },
    });
  }

  it('a run that comes due once the default $100 is spent is cancelled with the reason, with the rest of its batch', async () => {
    const batch = { id: `bl-${Date.now()}`, total: 2 };
    const s = await seed('limit-due', {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 1 } },
    });
    const second = await addRun(s, {
      status: 'pending',
      metadata: { manual: true, runOptions: {}, batch: { ...batch, index: 2 } },
    });
    await spend(s, 100);
    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId, runId: s.runId, manual: true });
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.status).toBe('cancelled');
    expect(run?.metadata).toMatchObject({ cancelReason: 'org_spend_limit_reached' });
    expect(String((run?.metadata as { cancelDetail?: string }).cancelDetail)).toMatch(
      /reached its monthly spend limit \(\$100\.00 spent of \$100\.00 this month\)/,
    );
    expect(await prisma.workflowRun.count({ where: { dailyRunId: s.runId } })).toBe(0);
    const after = await prisma.dailyRun.findUnique({ where: { id: second.id } });
    expect(after?.status).toBe('cancelled');
    expect(after?.metadata).toMatchObject({ cancelReason: 'org_spend_limit_reached' });
  });

  it('a step stopped by the limit fails the whole run, like the run cap', async () => {
    const s = await seed('limit-step', {
      workflows: [
        { id: 'wf', agents: ['builder', 'checker'], out: ['after'] },
        { id: 'after', agents: ['checker'], out: [] },
      ],
    });
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'wf');
    const builder = await stepByRef(wfr, 'builder');
    const reason = 'org_spend_limit_reached: monthly spend limit reached, org spent $100.10 of $100.00 this month';
    await reply(s, wfr, builder.id, { kind: 'budget_exhausted', reason });
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.status).toBe('failed');
    expect(run?.metadata).toMatchObject({ failureReason: 'org_spend_limit_reached', failureDetail: reason });
    expect(await prisma.workflowRun.count({ where: { dailyRunId: s.runId } })).toBe(1);
  });

  it('an org that turned the limit off runs past $100', async () => {
    const s = await seed('limit-off', { status: 'pending' });
    await prisma.organization.update({
      where: { id: s.organizationId },
      data: { monthlySpendCapDisabledAt: new Date() },
    });
    await spend(s, 500);
    await orchestrator.handleRunDue({ organizationId: s.organizationId, projectId: s.projectId, runId: s.runId, manual: true });
    expect(await runStatus(s.runId)).not.toBe('cancelled');
  });
});

env.describe('dry run is decided when the run starts', () => {
  it("records the project's dry-run setting on the run as it starts", async () => {
    const s = await seed('dry-run', {
      status: 'pending',
      metadata: { manual: true, runOptions: {} },
    });
    await prisma.project.update({ where: { id: s.projectId }, data: { dryRun: true } });
    await orchestrator.handleRunDue({
      organizationId: s.organizationId,
      projectId: s.projectId,
      runId: s.runId,
      manual: true,
    });
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.status).toBe('running');
    expect(run?.metadata).toMatchObject({ manual: true, runOptions: {}, dryRun: true });
    const started = recorded.find((e) => e.type === 'RUN_STARTED' && e.dailyRunId === s.runId);
    expect(started?.payload).toMatchObject({ dryRun: true });
  });

  it('records false for a project not in dry run', async () => {
    const s = await seed('not-dry-run', { status: 'pending' });
    await orchestrator.handleRunDue({
      organizationId: s.organizationId,
      projectId: s.projectId,
      runId: s.runId,
      manual: true,
    });
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.metadata).toMatchObject({ manual: true, dryRun: false });
  });
});
