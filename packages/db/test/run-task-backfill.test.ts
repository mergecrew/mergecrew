/**
 * The `daily_run_task` migration backfills the task on runs recorded
 * before daily_runs.task_title existed, from the task each run picked
 * up. Runs it can't tell anything about stay untitled, and a run that
 * already has a task keeps it. The backfill statement is read from the
 * migration file and re-run here, scoped to this test's org, so the
 * SQL that ships is the SQL under test. Its title / goal rules must
 * match runTaskFromIntentBody (packages/domain), checked side by side.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { runTaskFromIntentBody } from '@mergecrew/domain';
import { buildClientForUrl } from '../src/index.js';

const url = process.env.DATABASE_MIGRATE_URL ?? process.env.DATABASE_URL;
const prisma = url ? buildClientForUrl(url) : (null as never);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(HERE, '../prisma/migrations/20261203120000_daily_run_task/migration.sql');
const orgIds: string[] = [];

function backfillSql(organizationId: string): string {
  const sql = readFileSync(MIGRATION, 'utf8');
  const start = sql.indexOf('with picked as');
  expect(start).toBeGreaterThan(0);
  const tail = 'and r.task_intent_id is null;';
  expect(sql.trimEnd().endsWith(tail)).toBe(true);
  return sql
    .slice(start)
    .trimEnd()
    .replace(tail, `and r.task_intent_id is null and r.organization_id = '${organizationId}'::uuid;`);
}

afterAll(async () => {
  if (!url) return;
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.$disconnect();
});

describe.skipIf(!url)('daily_run_task backfill', () => {
  it('fills title and goal from the picked-up task, and leaves the rest alone', async () => {
    const org = await prisma.organization.create({
      data: { slug: `run-task-backfill-${Date.now()}`, name: 'Backfill' },
    });
    orgIds.push(org.id);
    const project = await prisma.project.create({ data: { organizationId: org.id, slug: 'p', name: 'P' } });
    const lc = await prisma.lifecycle.create({
      data: { organizationId: org.id, projectId: project.id, version: 1, sourceYaml: '', parsed: {} as any },
    });
    const mkRun = (data: Record<string, unknown> = {}) =>
      prisma.dailyRun.create({
        data: {
          organizationId: org.id,
          projectId: project.id,
          lifecycleId: lc.id,
          scheduledAt: new Date(),
          status: 'done',
          ...data,
        },
      });
    const mkIntent = (body: string, runId: string | null, at: number) =>
      prisma.intentInboxItem.create({
        data: {
          organizationId: org.id,
          projectId: project.id,
          body,
          status: runId ? 'picked_up' : 'queued',
          pickedUpRunId: runId,
          createdAt: new Date(at),
        },
      });

    const withTask = await mkRun();
    const bodies = {
      tagged: '  [small] [docs]\n## Add a CSV export\n\nFinance asked for it.\n\n- weekly\n',
      oneLine: 'Sentry issue 123: TypeError in checkout',
      long: `${'t'.repeat(300)}\n${'g'.repeat(3000)}`,
    };
    const first = await mkIntent(bodies.tagged, withTask.id, 1_000);
    await mkIntent('a later task the same run picked up', withTask.id, 2_000);
    const oneLine = await mkRun();
    await mkIntent(bodies.oneLine, oneLine.id, 1_000);
    const long = await mkRun();
    await mkIntent(bodies.long, long.id, 1_000);
    const noTask = await mkRun();
    await mkIntent('still queued, never picked up', null, 1_000);
    const alreadySet = await mkRun({ taskTitle: 'Kept as is' });
    await mkIntent('would overwrite', alreadySet.id, 1_000);

    await prisma.$executeRawUnsafe(backfillSql(org.id));

    const get = (id: string) =>
      prisma.dailyRun.findUniqueOrThrow({
        where: { id },
        select: { taskTitle: true, taskGoal: true, taskIntentId: true },
      });
    const asTs = (body: string) => {
      const { title, goal } = runTaskFromIntentBody(body);
      return { taskTitle: title, taskGoal: goal };
    };

    expect(await get(withTask.id)).toEqual({ ...asTs(bodies.tagged), taskIntentId: first.id });
    expect(await get(withTask.id)).toMatchObject({
      taskTitle: 'Add a CSV export',
      taskGoal: 'Finance asked for it.\n\n- weekly',
    });
    expect(await get(oneLine.id)).toMatchObject({ ...asTs(bodies.oneLine), taskGoal: null });
    const longRow = await get(long.id);
    expect(longRow).toMatchObject(asTs(bodies.long));
    expect(longRow.taskTitle).toHaveLength(200);
    expect(longRow.taskGoal).toHaveLength(2000);
    expect(await get(noTask.id)).toEqual({ taskTitle: null, taskGoal: null, taskIntentId: null });
    expect(await get(alreadySet.id)).toEqual({ taskTitle: 'Kept as is', taskGoal: null, taskIntentId: null });
  });
});
