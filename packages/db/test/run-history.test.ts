/**
 * Run history search (#1125) against a real Postgres: the generated
 * search columns, the queries behind the `history.*` skills, and their
 * isolation. Queries run as the RLS-enforced app role, like rls.test.ts.
 *
 * Seeds two orgs: org A with projects A1 and A2, org B with project B.
 * Every project's history mentions the same shared word, so a search that
 * leaked across projects or orgs would return the other project's rows.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { createRunHistoryStore, type TenantRunner } from '../src/run-history.js';

function appUrl(): string {
  if (process.env.DATABASE_APP_URL) return process.env.DATABASE_APP_URL;
  const base = process.env.DATABASE_URL ?? '';
  return base.replace(/^postgresql:\/\/[^@]+@/, 'postgresql://mergecrew_app:mergecrew_app@');
}

function migratorUrl(): string {
  return process.env.DATABASE_MIGRATE_URL || process.env.DATABASE_URL || '';
}

const hasDb = Boolean(process.env.DATABASE_URL);
const migrator = new PrismaClient({ adapter: new PrismaPg(migratorUrl()) });
const app = new PrismaClient({ adapter: new PrismaPg(appUrl()) });

/** withTenant on the app role, with the tenant set to `orgId`. */
const asTenant: TenantRunner = (orgId, fn) =>
  app.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`select set_config('app.org_id', $1, true)`, orgId);
    return fn(tx);
  });

const store = createRunHistoryStore(asTenant);
const stamp = Date.now();

interface Seeded {
  orgId: string;
  projectId: string;
  runId: string;
  stepId: string;
  toolCallId: string;
  failedEventId: string;
  reviewEventId: string;
  commentId: string;
  replyId: string;
}

let userId = '';
const orgIds: string[] = [];
let a1: Seeded;
let a2: Seeded;
let b: Seeded;

async function seedProject(orgId: string, slug: string, word: string): Promise<Seeded> {
  const project = await migrator.project.create({
    data: { organizationId: orgId, slug, name: slug },
  });
  const lifecycle = await migrator.lifecycle.create({
    data: {
      organizationId: orgId,
      projectId: project.id,
      version: 1,
      sourceYaml: 'version: 1',
      parsed: {},
    },
  });
  const run = await migrator.dailyRun.create({
    data: {
      organizationId: orgId,
      projectId: project.id,
      lifecycleId: lifecycle.id,
      scheduledAt: new Date(),
    },
  });
  const wf = await migrator.workflowRun.create({
    data: {
      organizationId: orgId,
      dailyRunId: run.id,
      workflowId: 'multi-agent',
      status: 'completed',
    },
  });
  const step = await migrator.agentStep.create({
    data: {
      organizationId: orgId,
      workflowRunId: wf.id,
      agentKind: 'QA',
      agentInstanceId: randomUUID(),
      status: 'completed',
      input: {},
    },
  });
  const toolCall = await migrator.toolCall.create({
    data: {
      organizationId: orgId,
      agentStepId: step.id,
      sequence: 1,
      skillName: 'build.run_unit_tests',
      input: { filter: 'checkout' },
      output: {
        output: {
          exitCode: 1,
          stdout: `FAIL src/checkout.spec.ts\nTypeError: cannot read properties of undefined (reading '${word}Total')\nshared zebrafish`,
        },
        brief: 'tests failed',
      },
      isError: false,
      startedAt: new Date(Date.UTC(2026, 10, 2, 10)),
      sideEffectClass: 'read',
    },
  });
  const base = {
    organizationId: orgId,
    projectId: project.id,
    dailyRunId: run.id,
    workflowRunId: wf.id,
    agentStepId: step.id,
  };
  const events = [
    { type: 'RUN_STARTED', payload: { note: 'started' } },
    {
      type: 'CHANGESET_TESTS_FAILED',
      payload: {
        summary: `checkout ${word} totals broke the unit tests`,
        failures: ['checkout.spec.ts'],
      },
    },
    {
      type: 'AGENT_TOOL_CALL',
      payload: { name: 'build.run_unit_tests', brief: `zebrafish ${word}` },
    },
    {
      type: 'REVIEW_CHANGES_REQUESTED',
      payload: {
        requestedChanges: [`Add a rollback for the ${word} migration`, 'shared zebrafish'],
      },
    },
    { type: 'RUN_FAILED', payload: { reason: 'tests failed' } },
  ];
  const ids: string[] = [];
  for (const [i, e] of events.entries()) {
    const eventId = randomUUID();
    ids.push(eventId);
    await migrator.timelineEvent.create({
      data: {
        ...base,
        eventId,
        type: e.type,
        actor: {
          kind: 'agent',
          id: step.id,
          agentKind: e.type.startsWith('REVIEW') ? 'Reviewer' : 'QA',
        },
        payload: e.payload,
        occurredAt: new Date(Date.UTC(2026, 10, 2, 10, i)),
      },
    });
  }
  const changeset = await migrator.changeset.create({
    data: {
      id: `cs-${slug}-${stamp}`,
      organizationId: orgId,
      projectId: project.id,
      dailyRunId: run.id,
      title: 'Fix totals',
      branch: `mc/${slug}`,
    },
  });
  const comment = await migrator.changesetComment.create({
    data: {
      organizationId: orgId,
      changesetId: changeset.id,
      userId,
      filePath: 'src/checkout.ts',
      body: `Keep the ${word} retry loop bounded (zebrafish).`,
    },
  });
  const reply = await migrator.changesetComment.create({
    data: {
      organizationId: orgId,
      changesetId: changeset.id,
      userId,
      filePath: 'src/checkout.ts',
      body: 'Done, capped at three.',
      parentId: comment.id,
    },
  });
  return {
    orgId,
    projectId: project.id,
    runId: run.id,
    stepId: step.id,
    toolCallId: toolCall.id,
    failedEventId: ids[1]!,
    reviewEventId: ids[3]!,
    commentId: comment.id,
    replyId: reply.id,
  };
}

beforeAll(async () => {
  if (!hasDb) return;
  const user = await migrator.user.create({ data: { email: `history-${stamp}@example.test` } });
  userId = user.id;
  const orgA = await migrator.organization.create({
    data: { slug: `history-a-${stamp}`, name: 'History A' },
  });
  const orgB = await migrator.organization.create({
    data: { slug: `history-b-${stamp}`, name: 'History B' },
  });
  orgIds.push(orgA.id, orgB.id);
  a1 = await seedProject(orgA.id, 'a-one', 'alpha');
  a2 = await seedProject(orgA.id, 'a-two', 'bravo');
  b = await seedProject(orgB.id, 'b-one', 'charlie');
});

afterAll(async () => {
  if (hasDb) {
    for (const id of orgIds) await migrator.organization.delete({ where: { id } }).catch(() => {});
    if (userId) await migrator.user.delete({ where: { id: userId } }).catch(() => {});
  }
  await migrator.$disconnect();
  await app.$disconnect();
});

const scope = (s: Seeded) => ({ organizationId: s.orgId, projectId: s.projectId });

describe.skipIf(!hasDb)('run history search (Postgres)', () => {
  it('finds a past CI failure and a reviewer comment by keywords', async () => {
    const ci = await store.search({ ...scope(a1), query: 'checkout unit tests failed', limit: 10 });
    expect(ci.some((h) => h.source === 'events' && h.id === a1.failedEventId)).toBe(true);
    expect(ci.some((h) => h.source === 'tool_calls' && h.id === a1.toolCallId)).toBe(true);
    const failed = ci.find((h) => h.id === a1.failedEventId)!;
    expect(failed).toMatchObject({
      runId: a1.runId,
      kind: 'CHANGESET_TESTS_FAILED',
      agentKind: 'QA',
      seq: expect.any(String),
    });
    expect(failed.snippet).toContain('**');

    const review = await store.search({ ...scope(a1), query: 'rollback migration', limit: 10 });
    expect(review.map((h) => h.id)).toContain(a1.reviewEventId);
    const comment = await store.search({ ...scope(a1), query: '"retry loop"', limit: 10 });
    expect(comment.map((h) => [h.source, h.id])).toContainEqual(['comments', a1.commentId]);
  });

  it('never returns another project or org', async () => {
    for (const s of [a1, a2, b]) {
      const hits = await store.search({ ...scope(s), query: 'zebrafish', limit: 25 });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((h) => h.runId === s.runId)).toBe(true);
    }
    // Another project's own word finds nothing from here.
    expect(await store.search({ ...scope(a1), query: 'bravo', limit: 25 })).toEqual([]);
    expect(await store.search({ ...scope(a1), query: 'charlie', limit: 25 })).toEqual([]);
    // Naming another org's project under your own tenant finds nothing.
    expect(
      await store.search({
        organizationId: a1.orgId,
        projectId: b.projectId,
        query: 'zebrafish',
        limit: 25,
      }),
    ).toEqual([]);
  });

  it('RLS alone hides another org even when the query names it', async () => {
    // Tenant set to org B, query filters on org A: the policy wins.
    const wrongTenant = createRunHistoryStore((_org, fn) => asTenant(b.orgId, fn));
    expect(await wrongTenant.search({ ...scope(a1), query: 'zebrafish', limit: 25 })).toEqual([]);
    expect(await wrongTenant.toolCall({ ...scope(a1), id: a1.toolCallId })).toBeNull();
    expect(
      await wrongTenant.eventWindow({
        ...scope(a1),
        eventId: a1.failedEventId,
        before: 2,
        after: 2,
      }),
    ).toBeNull();
    expect((await wrongTenant.describe(scope(a1))).events).toBe(0);
  });

  it('applies filters and leaves AGENT_TOOL_CALL events to the tool-call source', async () => {
    const reviewer = await store.search({
      ...scope(a1),
      query: 'zebrafish',
      agentKind: 'Reviewer',
      limit: 25,
    });
    expect(reviewer.map((h) => h.id)).toEqual([a1.reviewEventId]);
    const onlyTests = await store.search({
      ...scope(a1),
      query: 'checkout',
      eventTypes: ['CHANGESET_TESTS_FAILED'],
      limit: 25,
    });
    expect(onlyTests.map((h) => h.id)).toEqual([a1.failedEventId]);
    const bySkill = await store.search({
      ...scope(a1),
      query: 'zebrafish',
      skill: 'build.run_unit_tests',
      limit: 25,
    });
    expect(bySkill.map((h) => h.source)).toEqual(['tool_calls']);
    const all = await store.search({ ...scope(a1), query: 'zebrafish', limit: 25 });
    expect(all.some((h) => h.kind === 'AGENT_TOOL_CALL')).toBe(false);
    expect(
      await store.search({
        ...scope(a1),
        query: 'zebrafish',
        since: new Date(Date.UTC(2030, 0, 1)),
        limit: 25,
      }),
    ).toEqual([]);
    expect(
      await store.search({ ...scope(a1), query: 'zebrafish', runId: a2.runId, limit: 25 }),
    ).toEqual([]);
    expect((await store.search({ ...scope(a1), query: 'zebrafish', limit: 1 })).length).toBe(1);
    // Stop words only: an empty query matches nothing (and doesn't error).
    expect(await store.search({ ...scope(a1), query: 'the and of', limit: 5 })).toEqual([]);
  });

  it('reads tool calls, event windows, runs and comment threads, in this project only', async () => {
    const byId = await store.toolCall({ ...scope(a1), id: a1.toolCallId });
    expect(byId).toMatchObject({
      runId: a1.runId,
      agentKind: 'QA',
      sequence: 1,
      skillName: 'build.run_unit_tests',
    });
    expect(JSON.stringify(byId!.output)).toContain('alphaTotal');
    const bySeq = await store.toolCall({ ...scope(a1), agentStepId: a1.stepId, sequence: 1 });
    expect(bySeq?.id).toBe(a1.toolCallId);
    expect(await store.toolCall({ ...scope(a2), id: a1.toolCallId })).toBeNull();

    const win = await store.eventWindow({
      ...scope(a1),
      eventId: a1.failedEventId,
      before: 1,
      after: 1,
    });
    expect(win!.events.map((e) => e.type)).toEqual([
      'RUN_STARTED',
      'CHANGESET_TESTS_FAILED',
      'AGENT_TOOL_CALL',
    ]);
    expect(win).toMatchObject({ anchorIndex: 1, hasMoreBefore: false, hasMoreAfter: true });
    expect(
      await store.eventWindow({ ...scope(a2), eventId: a1.failedEventId, before: 1, after: 1 }),
    ).toBeNull();

    const run = await store.runEvents({ ...scope(a1), runId: a1.runId, offset: 3, limit: 10 });
    expect(run!.total).toBe(5);
    expect(run!.events.map((e) => e.type)).toEqual(['REVIEW_CHANGES_REQUESTED', 'RUN_FAILED']);
    expect(
      await store.runEvents({ ...scope(a2), runId: a1.runId, offset: 0, limit: 10 }),
    ).toBeNull();

    const thread = await store.commentThread({ ...scope(a1), id: a1.replyId });
    expect(thread!.map((c) => c.id)).toEqual([a1.commentId, a1.replyId]);
    expect(await store.commentThread({ ...scope(a2), id: a1.commentId })).toBeNull();
  });

  it('describes only this project', async () => {
    const d = await store.describe(scope(a1));
    expect(d).toMatchObject({ runs: 1, events: 5, toolCalls: 1, comments: 2 });
    expect(d.agentKinds).toEqual([{ kind: 'QA', steps: 1 }]);
    expect(d.eventTypes.map((t) => t.type).sort()).toEqual(
      [
        'AGENT_TOOL_CALL',
        'CHANGESET_TESTS_FAILED',
        'REVIEW_CHANGES_REQUESTED',
        'RUN_FAILED',
        'RUN_STARTED',
      ].sort(),
    );
  });

  it('indexes very large outputs without failing the insert, including their tail', async () => {
    const step = await migrator.agentStep.findUniqueOrThrow({ where: { id: a1.stepId } });
    const huge = `${'lorem ipsum dolor '.repeat(150_000)} quokkasentinel`; // ~2.7 MB
    const row = await migrator.toolCall.create({
      data: {
        organizationId: step.organizationId,
        agentStepId: step.id,
        sequence: 2,
        skillName: 'repo.read_file',
        input: { path: 'big.log' },
        output: { output: { content: huge }, brief: 'read' },
        startedAt: new Date(Date.UTC(2026, 10, 2, 11)),
        sideEffectClass: 'read',
      },
    });
    const hits = await store.search({ ...scope(a1), query: 'quokkasentinel', limit: 5 });
    expect(hits.map((h) => h.id)).toEqual([row.id]);
    expect(hits[0]!.snippet).toContain('**quokkasentinel**');
  });
});
