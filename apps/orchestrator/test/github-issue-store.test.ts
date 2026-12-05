/**
 * The Prisma task store behind the issue sync, against a real database:
 * one queued task per issue (partial unique index), and updates / cancels
 * that only touch still-queued rows.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildClientForUrl } from '@mergecrew/db';
import { prismaIssueTaskStore } from '../src/github-issue-sync.js';
import { integrationEnv } from './integration-env.js';

const env = integrationEnv({ db: true });

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const PREFIX = `issue-store-test-${Date.now()}`;
let orgId = '';
let projectId = '';

beforeAll(async () => {
  if (!env.ready) return;
  const org = await prisma.organization.create({ data: { slug: PREFIX, name: 'Issue store' } });
  const project = await prisma.project.create({ data: { organizationId: org.id, slug: 'p', name: 'P' } });
  orgId = org.id;
  projectId = project.id;
});

afterAll(async () => {
  if (!env.ready) return;
  await prisma.organization.deleteMany({ where: { slug: PREFIX } });
  await prisma.$disconnect();
});

env.describe('prismaIssueTaskStore', () => {
  it('keeps one queued task per issue, and only touches queued rows', async () => {
    const store = prismaIssueTaskStore(orgId);
    const sourceKey = 'github:issue:acme/widgets#1';
    const task = {
      organizationId: orgId,
      projectId,
      sourceKey,
      body: 'Fix it',
      issueUrl: 'https://github.com/acme/widgets/issues/1',
      issueNumber: 1,
    };
    expect(await store.create(task)).toBe(true);
    expect(await store.create(task)).toBe(false);

    const [row] = await store.listForIssue(projectId, sourceKey);
    expect(row).toMatchObject({ status: 'queued', body: 'Fix it', runActive: false });

    await store.updateBody(row!.id, 'Fix it better', task.issueUrl);
    await store.cancel([row!.id], 'issue_closed');
    await store.updateBody(row!.id, 'too late', task.issueUrl);
    const [after] = await store.listForIssue(projectId, sourceKey);
    expect(after).toMatchObject({ status: 'cancelled', cancelReason: 'issue_closed', body: 'Fix it better' });

    // A cancelled row doesn't block a new queued one.
    expect(await store.create(task)).toBe(true);
    const saved = await prisma.intentInboxItem.findMany({ where: { projectId, sourceKey }, orderBy: { createdAt: 'asc' } });
    expect(saved.map((r) => r.status)).toEqual(['cancelled', 'queued']);
    expect(saved[1]).toMatchObject({ issueNumber: 1, issueUrl: task.issueUrl, submittedByUserId: null });
  });

  it("filedByBacklogRun: only this project's create_issue calls that applied the approval label", async () => {
    const lc = await prisma.lifecycle.create({
      data: { organizationId: orgId, projectId, version: 1, sourceYaml: '', parsed: {} as any },
    });
    const run = await prisma.dailyRun.create({
      data: {
        organizationId: orgId,
        projectId,
        lifecycleId: lc.id,
        scheduledAt: new Date(),
        status: 'done',
      },
    });
    const wfr = await prisma.workflowRun.create({
      data: { organizationId: orgId, dailyRunId: run.id, workflowId: 'wf', status: 'done' },
    });
    const step = await prisma.agentStep.create({
      data: {
        organizationId: orgId,
        workflowRunId: wfr.id,
        agentKind: 'Planner',
        agentInstanceId: '00000000-0000-4000-a000-000000000002',
        status: 'done',
        input: {} as any,
      },
    });
    const filing = (sequence: number, id: string, labels: string[], isError = false) =>
      prisma.toolCall.create({
        data: {
          organizationId: orgId,
          agentStepId: step.id,
          sequence,
          skillName: 'tracker.create_issue',
          input: {} as any,
          output: {
            output: { id, title: 't', url: `https://github.com/acme/widgets/issues/${id}`, labels },
            brief: `created ${id}`,
          } as any,
          isError,
          startedAt: new Date(),
          sideEffectClass: 'write_external',
        },
      });
    await filing(1, '71', ['mergecrew:proposed', 'mergecrew:ready']);
    await filing(2, '72', ['mergecrew:proposed']);
    await filing(3, '73', ['mergecrew:proposed', 'mergecrew:ready'], true);

    const store = prismaIssueTaskStore(orgId);
    const ask = (number: number, over: Record<string, string> = {}) =>
      store.filedByBacklogRun!({
        projectId,
        repoFullName: 'acme/widgets',
        number,
        approvalLabel: 'mergecrew:ready',
        ...over,
      });
    expect(await ask(71)).toBe(true);
    // Filed without the approval label (not backlog mode, or the setting was off).
    expect(await ask(72)).toBe(false);
    // The call failed.
    expect(await ask(73)).toBe(false);
    // Another project, or another repo.
    expect(await ask(71, { projectId: '00000000-0000-4000-a000-000000000009' })).toBe(false);
    expect(await ask(71, { repoFullName: 'acme/other' })).toBe(false);
  });

  it('does not constrain other sources (e.g. Sentry) to one queued task', async () => {
    for (let i = 0; i < 2; i++) {
      await prisma.intentInboxItem.create({
        data: { organizationId: orgId, projectId, body: 'err', sourceKey: 'sentry:issue:9' },
      });
    }
    expect(await prisma.intentInboxItem.count({ where: { projectId, sourceKey: 'sentry:issue:9', status: 'queued' } })).toBe(2);
  });
});
