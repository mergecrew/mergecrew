/**
 * Claiming queued tasks, against a real database:
 *
 *   - the oldest queued task is taken, flipped to picked_up with the run id
 *   - its repo context paths come along for the Planner / PM input
 *   - cancelled (or already picked up) tasks are never taken
 *   - nothing queued → null
 *   - the task saved on the run at start is claimed first, and the run's
 *     saved task follows what was actually claimed
 */
import { afterAll, describe, expect, it } from 'vitest';
import { buildClientForUrl } from '@mergecrew/db';
import {
  claimQueuedIntent,
  contextPathsInstruction,
  releaseUnclaimedRunTask,
  runPickedUpTask,
  takeRunTask,
} from '../src/intent-claim.js';

const hasDb = !!process.env.DATABASE_URL;
const prisma = hasDb ? buildClientForUrl(process.env.DATABASE_URL!) : (null as never);
const PREFIX = `intent-claim-${Date.now()}`;
const orgIds: string[] = [];

async function seed(suffix: string) {
  const org = await prisma.organization.create({ data: { slug: `${PREFIX}-${suffix}`, name: suffix } });
  orgIds.push(org.id);
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P' },
  });
  const lc = await prisma.lifecycle.create({
    data: { organizationId: org.id, projectId: project.id, version: 1, sourceYaml: '', parsed: {} as any },
  });
  const run = await prisma.dailyRun.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      lifecycleId: lc.id,
      scheduledAt: new Date(),
      status: 'running',
    },
  });
  return { organizationId: org.id, projectId: project.id, runId: run.id };
}

async function intent(
  s: { organizationId: string; projectId: string },
  body: string,
  opts: { status?: string; contextPaths?: string[]; at: number; queueRank?: number },
) {
  return prisma.intentInboxItem.create({
    data: {
      organizationId: s.organizationId,
      projectId: s.projectId,
      body,
      status: opts.status ?? 'queued',
      contextPaths: opts.contextPaths ?? [],
      createdAt: new Date(opts.at),
      ...(opts.queueRank !== undefined ? { queueRank: opts.queueRank } : {}),
    },
  });
}

afterAll(async () => {
  if (!hasDb) return;
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.$disconnect();
});

describe.skipIf(!hasDb)('claimQueuedIntent', () => {
  it('takes the oldest queued task, with its context paths, skipping cancelled ones', async () => {
    const s = await seed('oldest');
    await intent(s, 'withdrawn', { status: 'cancelled', at: 1_000 });
    const first = await intent(s, 'Add a CSV export', {
      contextPaths: ['docs/MISSION.md', 'docs/specs/'],
      at: 2_000,
    });
    await intent(s, 'later task', { at: 3_000 });

    const claimed = await claimQueuedIntent(s.organizationId, s.projectId, s.runId);
    expect(claimed).toMatchObject({
      id: first.id,
      body: 'Add a CSV export',
      contextPaths: ['docs/MISSION.md', 'docs/specs/'],
    });
    const row = await prisma.intentInboxItem.findUniqueOrThrow({ where: { id: first.id } });
    expect(row.status).toBe('picked_up');
    expect(row.pickedUpRunId).toBe(s.runId);

    const next = await claimQueuedIntent(s.organizationId, s.projectId, s.runId);
    expect(next?.body).toBe('later task');
    expect(next?.contextPaths).toEqual([]);
  });

  it('takes ranked tasks first, lowest rank first, then unranked ones oldest first', async () => {
    const s = await seed('ranked');
    await intent(s, 'old hand-typed task', { at: 1_000 });
    await intent(s, 'later epic, low issue number', { at: 2_000, queueRank: 1_000_005 });
    await intent(s, 'first epic, high issue number', { at: 3_000, queueRank: 140 });
    await intent(s, 'first epic, low issue number', { at: 4_000, queueRank: 127 });
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      order.push((await claimQueuedIntent(s.organizationId, s.projectId, s.runId))!.body);
    }
    expect(order).toEqual([
      'first epic, low issue number',
      'first epic, high issue number',
      'later epic, low issue number',
      'old hand-typed task',
    ]);
  });

  it("records the claimed task on the run, and keeps the run's first task on a second claim", async () => {
    const s = await seed('records');
    const first = await intent(s, '[small] Add a CSV export\n\nFinance asked for it.', { at: 1_000 });
    await intent(s, 'later task', { at: 2_000 });
    await claimQueuedIntent(s.organizationId, s.projectId, s.runId);
    let run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run).toMatchObject({ taskTitle: 'Add a CSV export', taskGoal: 'Finance asked for it.', taskIntentId: first.id });
    await claimQueuedIntent(s.organizationId, s.projectId, s.runId);
    run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run.taskIntentId).toBe(first.id);
  });

  it('claims the task saved on the run at start before older queued ones', async () => {
    const s = await seed('saved');
    await intent(s, 'older task', { at: 1_000 });
    const chosen = await intent(s, 'Run this one', { at: 2_000 });
    await prisma.dailyRun.update({
      where: { id: s.runId },
      data: { taskTitle: 'Run this one', taskIntentId: chosen.id },
    });
    const claimed = await claimQueuedIntent(s.organizationId, s.projectId, s.runId);
    expect(claimed?.id).toBe(chosen.id);
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run.taskIntentId).toBe(chosen.id);
  });

  it('moves the run to the task it really claimed when the saved one was cancelled', async () => {
    const s = await seed('moved');
    const saved = await intent(s, 'Withdrawn task', { status: 'cancelled', at: 1_000 });
    const other = await intent(s, 'Fix the footer', { at: 2_000 });
    await prisma.dailyRun.update({
      where: { id: s.runId },
      data: { taskTitle: 'Withdrawn task', taskIntentId: saved.id },
    });
    expect((await claimQueuedIntent(s.organizationId, s.projectId, s.runId))?.id).toBe(other.id);
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run).toMatchObject({ taskTitle: 'Fix the footer', taskGoal: null, taskIntentId: other.id });
  });

  it('clears a saved task the run never claimed when nothing is left to claim', async () => {
    const s = await seed('cleared');
    const saved = await intent(s, 'Withdrawn task', { status: 'cancelled', at: 1_000 });
    await prisma.dailyRun.update({
      where: { id: s.runId },
      data: { taskTitle: 'Withdrawn task', taskIntentId: saved.id },
    });
    expect(await claimQueuedIntent(s.organizationId, s.projectId, s.runId)).toBeNull();
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run).toMatchObject({ taskTitle: null, taskGoal: null, taskIntentId: null });
  });

  it('keeps the saved task when the run already picked it up', async () => {
    const s = await seed('kept');
    const mine = await intent(s, 'My task', { at: 1_000 });
    await claimQueuedIntent(s.organizationId, s.projectId, s.runId);
    await releaseUnclaimedRunTask(s.organizationId, s.runId);
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run).toMatchObject({ taskTitle: 'My task', taskIntentId: mine.id });
  });

  it('returns null when nothing is queued', async () => {
    const s = await seed('empty');
    await intent(s, 'gone', { status: 'cancelled', at: 1_000 });
    expect(await claimQueuedIntent(s.organizationId, s.projectId, s.runId)).toBeNull();
  });
});

describe.skipIf(!hasDb)('takeRunTask (no-plan Coder)', () => {
  it("claims the run's task in claim order, once, and announces only that claim", async () => {
    const s = await seed('take');
    await intent(s, 'withdrawn', { status: 'cancelled', at: 500 });
    const first = await intent(s, '[quick] Fix the footer link', {
      contextPaths: ['docs/'],
      at: 1_000,
    });
    await intent(s, 'later task', { at: 2_000 });
    const announced: string[] = [];
    const onClaimed = async (i: { id: string }) => announced.push(i.id);

    expect(await runPickedUpTask(s.organizationId, s.projectId, s.runId)).toBeNull();
    const taken = await takeRunTask(s.organizationId, s.projectId, s.runId, onClaimed);
    expect(taken).toMatchObject({
      id: first.id,
      body: '[quick] Fix the footer link',
      contextPaths: ['docs/'],
    });
    const row = await prisma.intentInboxItem.findUniqueOrThrow({ where: { id: first.id } });
    expect(row).toMatchObject({ status: 'picked_up', pickedUpRunId: s.runId });
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run).toMatchObject({ taskTitle: 'Fix the footer link', taskIntentId: first.id });

    // A loop-back round keeps the same task: no second claim, no second announcement.
    const again = await takeRunTask(s.organizationId, s.projectId, s.runId, onClaimed);
    expect(again?.id).toBe(first.id);
    expect(announced).toEqual([first.id]);
    expect(
      await prisma.intentInboxItem.count({ where: { projectId: s.projectId, status: 'queued' } }),
    ).toBe(1);
    expect((await runPickedUpTask(s.organizationId, s.projectId, s.runId))?.id).toBe(first.id);
  });

  it('takes the task saved on the run first', async () => {
    const s = await seed('take-saved');
    await intent(s, 'older task', { at: 1_000 });
    const chosen = await intent(s, '[quick] This one', { at: 2_000 });
    await prisma.dailyRun.update({
      where: { id: s.runId },
      data: { taskTitle: 'This one', taskIntentId: chosen.id },
    });
    expect((await takeRunTask(s.organizationId, s.projectId, s.runId))?.id).toBe(chosen.id);
  });

  it('returns null when nothing is queued', async () => {
    const s = await seed('take-empty');
    expect(await takeRunTask(s.organizationId, s.projectId, s.runId)).toBeNull();
  });
});

describe('contextPathsInstruction', () => {
  it('is empty without paths and tells the agent to read them first otherwise', () => {
    expect(contextPathsInstruction([])).toBe('');
    const line = contextPathsInstruction(['docs/specs/']);
    expect(line).toMatch(/Before planning, read/);
    expect(line).toMatch(/repo\.read_file/);
    expect(line).toMatch(/repo\.list_paths/);
  });
});
