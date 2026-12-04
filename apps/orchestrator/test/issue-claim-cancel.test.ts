/**
 * Claim-time re-check against a real database:
 *
 *   - the orchestrator's system cancel ends a run whose issue turned out
 *     to be taken or closed, aborts its in-flight step, and lets a
 *     "Run now" batch move on to its next run;
 *   - the run ↔ issue store finds a run's issue tasks (including one a
 *     plan-only run handed back), records the label state, and cancels
 *     the run's task with a reason the issue sync owns.
 */

import { afterAll, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import { RUN_CANCEL_CHANNEL, type Eventlog } from '@mergecrew/eventlog';
import { Orchestrator } from '../src/orchestrator.js';
import { prismaRunCommentStore } from '../src/issue-run-comments.js';
import { integrationEnv } from './integration-env.js';

const env = integrationEnv({ db: true, redis: true });

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const PREFIX = `issue-claim-cancel-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));
const runDue = env.when(() => new Queue('run.due', { connection: conn }));

const recorded: Array<{ type: string; dailyRunId?: string; payload?: Record<string, unknown> }> = [];
const eventlog = {
  emit: async (e: { type: string; dailyRunId?: string; payload?: any }) => {
    recorded.push({ type: e.type, dailyRunId: e.dailyRunId, payload: e.payload });
  },
} as unknown as Eventlog;
const published: Array<{ channel: string; payload: any }> = [];
const pubsub = {
  async publish(channel: string, payload: unknown) {
    published.push({ channel, payload });
  },
};

const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }), pubsub }),
);

const orgIds: string[] = [];

async function seed(suffix: string, metadata: Record<string, unknown> = { manual: true }) {
  const org = await prisma.organization.create({ data: { slug: `${PREFIX}-${suffix}`, name: suffix } });
  orgIds.push(org.id);
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id].filter(Boolean).join(',');
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P', graphProfile: 'fast' },
  });
  const lc = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: {
        lifecycle: { workflows: [{ id: 'plan', agents: ['planner'], out: [] }] },
        agents: { planner: { kind: 'Planner' } },
      } as any,
    },
  });
  const run = await addRun({ organizationId: org.id, projectId: project.id, lifecycleId: lc.id }, 'running', metadata);
  return { organizationId: org.id, projectId: project.id, lifecycleId: lc.id, runId: run.id };
}

type Seed = Awaited<ReturnType<typeof seed>>;

async function addRun(
  s: Pick<Seed, 'organizationId' | 'projectId' | 'lifecycleId'>,
  status: 'running' | 'pending',
  metadata: Record<string, unknown>,
  at = new Date(),
) {
  return prisma.dailyRun.create({
    data: {
      organizationId: s.organizationId,
      projectId: s.projectId,
      lifecycleId: s.lifecycleId,
      scheduledAt: at,
      ...(status === 'running' ? { startedAt: new Date() } : {}),
      status,
      metadata: metadata as any,
    },
  });
}

const issueTask = (s: Seed, n: number, extra: Record<string, unknown> = {}) =>
  prisma.intentInboxItem.create({
    data: {
      organizationId: s.organizationId,
      projectId: s.projectId,
      body: `Issue ${n}`,
      sourceKey: `github:issue:acme/widgets#${n}`,
      issueNumber: n,
      ...extra,
    },
  });

afterAll(async () => {
  if (!env.ready) return;
  for (const id of orgIds) {
    await prisma.changeset.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.intentInboxItem.deleteMany({ where: { organizationId: id } }).catch(() => {});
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

env.describe('system cancel for an issue that is not available', () => {
  it('ends the run with the reason, aborts its step, and only once', async () => {
    const s = await seed('cancel');
    const args = { organizationId: s.organizationId, projectId: s.projectId, runId: s.runId, reason: 'issue_claimed' as const };
    expect(await orchestrator.cancelRunForReason(args)).toBe(true);
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.status).toBe('cancelled');
    expect(run?.finishedAt).toBeTruthy();
    expect(run?.metadata).toMatchObject({ manual: true, cancelReason: 'issue_claimed' });
    expect(recorded.filter((e) => e.dailyRunId === s.runId)).toEqual([
      { type: 'RUN_CANCELLED', dailyRunId: s.runId, payload: { reason: 'issue_claimed' } },
    ]);
    expect(published).toContainEqual({
      channel: RUN_CANCEL_CHANNEL,
      payload: { organizationId: s.organizationId, runId: s.runId, reason: 'issue_claimed' },
    });

    // Replays, and runs that already ended, change nothing.
    expect(await orchestrator.cancelRunForReason(args)).toBe(false);
    await prisma.dailyRun.update({ where: { id: s.runId }, data: { status: 'done' } });
    expect(await orchestrator.cancelRunForReason({ ...args, reason: 'issue_closed' })).toBe(false);
    expect(recorded.filter((e) => e.dailyRunId === s.runId)).toHaveLength(1);
  });

  it("the batch's next run still starts once the aborted step stops", async () => {
    const batch = { id: `bi-${Date.now()}`, total: 2 };
    const s = await seed('batch', { manual: true, runOptions: {}, batch: { ...batch, index: 1 } });
    const second = await addRun(s, 'pending', { manual: true, runOptions: {}, batch: { ...batch, index: 2 } }, new Date(Date.now() + 5));
    const wfr = await orchestrator.startWorkflow(s.organizationId, s.projectId, s.runId, 'plan');
    const step = (await prisma.agentStep.findMany({ where: { workflowRunId: wfr } }))[0]!;

    await orchestrator.cancelRunForReason({
      organizationId: s.organizationId,
      projectId: s.projectId,
      runId: s.runId,
      reason: 'issue_closed',
    });
    await orchestrator.onStepReply({
      organizationId: s.organizationId,
      projectId: s.projectId,
      runId: s.runId,
      workflowRunId: wfr,
      stepId: step.id,
      // The runner echoes its job's dispatch generation in the reply.
      credentialGeneration: step.credentialGeneration,
      outcome: { kind: 'cancelled' },
    });
    expect((await prisma.dailyRun.findUnique({ where: { id: s.runId } }))?.status).toBe('cancelled');
    expect((await prisma.dailyRun.findUnique({ where: { id: second.id } }))?.status).toBe('pending');
    expect((await runDue.getJob(`batch-run-${second.id}`))?.data).toMatchObject({ runId: second.id });
  });
});

env.describe('prismaRunCommentStore (claim label)', () => {
  it("finds the run's issue tasks, records the label, and hands a task back to the sync", async () => {
    const s = await seed('store');
    const store = prismaRunCommentStore(s.organizationId);
    const picked = await issueTask(s, 1, { status: 'picked_up', pickedUpRunId: s.runId });
    // A plan-only run handed this one back to the queue after labelling it.
    const handedBack = await issueTask(s, 2, { issueLabelState: 'added', issueLabelRunId: s.runId });
    await issueTask(s, 3, { status: 'picked_up' });
    await prisma.intentInboxItem.create({
      data: { organizationId: s.organizationId, projectId: s.projectId, body: 'typed', pickedUpRunId: s.runId, status: 'picked_up' },
    });

    const tasks = await store.issueTasks(s.runId);
    expect(tasks.map((t) => t.id)).toEqual([picked.id, handedBack.id]);
    expect(tasks[1]).toMatchObject({ pickedUpRunId: null, issueLabelState: 'added', issueLabelRunId: s.runId });

    expect(await store.labelHeldByProject(s.projectId, 'github:issue:acme/widgets#1', picked.id)).toBe(false);
    expect(await store.labelHeldByProject(s.projectId, 'github:issue:acme/widgets#2', picked.id)).toBe(true);
    expect(await store.labelHeldByProject(s.projectId, 'github:issue:acme/widgets#2', handedBack.id)).toBe(false);

    await store.saveLabel(picked.id, s.runId, 'skipped');
    await store.releaseTask(picked.id, s.runId, 'issue_claimed');
    // Only the run's own picked-up task is released.
    await store.releaseTask(handedBack.id, s.runId, 'issue_claimed');
    const after = await prisma.intentInboxItem.findMany({ where: { id: { in: [picked.id, handedBack.id] } } });
    expect(after.find((t) => t.id === picked.id)).toMatchObject({
      status: 'cancelled',
      cancelReason: 'issue_claimed',
      pickedUpRunId: s.runId,
      issueLabelState: 'skipped',
      issueLabelRunId: s.runId,
    });
    expect(after.find((t) => t.id === handedBack.id)).toMatchObject({ status: 'queued', cancelReason: null });
  });

  it('knows whether the run opened a real pull request', async () => {
    const s = await seed('pr');
    const store = prismaRunCommentStore(s.organizationId);
    expect((await store.loadRun(s.runId))?.openedPr).toBe(false);
    const cs = {
      organizationId: s.organizationId,
      projectId: s.projectId,
      dailyRunId: s.runId,
      title: 'fix',
      branch: `mergecrew/${s.runId}`,
    };
    await prisma.changeset.create({ data: { ...cs, id: `cs-dry-${s.runId.slice(0, 8)}`, isDryRun: true, prNumber: 3 } });
    await prisma.changeset.create({ data: { ...cs, id: `cs-none-${s.runId.slice(0, 8)}` } });
    expect((await store.loadRun(s.runId))?.openedPr).toBe(false);
    await prisma.changeset.create({ data: { ...cs, id: `cs-pr-${s.runId.slice(0, 8)}`, prNumber: 9, status: 'pr_open' } });
    expect((await store.loadRun(s.runId))?.openedPr).toBe(true);
  });
});
