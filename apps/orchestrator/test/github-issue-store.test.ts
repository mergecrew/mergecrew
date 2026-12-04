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

  it('does not constrain other sources (e.g. Sentry) to one queued task', async () => {
    for (let i = 0; i < 2; i++) {
      await prisma.intentInboxItem.create({
        data: { organizationId: orgId, projectId, body: 'err', sourceKey: 'sentry:issue:9' },
      });
    }
    expect(await prisma.intentInboxItem.count({ where: { projectId, sourceKey: 'sentry:issue:9', status: 'queued' } })).toBe(2);
  });
});
