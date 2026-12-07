/**
 * Branch update runs end to end in the orchestrator (needs Postgres and
 * Redis, like careful-flow.test.ts). We play the runner: mark each
 * dispatched step done with the output the runner records, then reply.
 *
 * What this catches:
 *   - startBranchUpdate makes a run of its own with a Coder step, and
 *     won't start a second update of the same changeset
 *   - a pushed update goes to the reviewers; their approval ends the run
 *     with the outcome saved (auto-merge then merges the new head)
 *   - a PLAN_GAP ends the run without review and hands the PR back
 *   - changes requested loop back to the Coder
 *   - the PR's workflow `out` doesn't start after an update
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import type { Eventlog } from '@mergecrew/eventlog';
import { Orchestrator } from '../src/orchestrator.js';
import type { StartBranchUpdate } from '../src/branch-update.js';
import { integrationEnv } from './integration-env.js';
import { dispatchGenerationOf } from './dispatch-generation.js';

const env = integrationEnv({ db: true, redis: true });

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const TEST_PREFIX = `branch-update-test-${Date.now()}`;

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const conn = env.when(() => new IORedis(REDIS_URL, { maxRetriesPerRequest: null }));

interface RecordedEvent {
  type: string;
  dailyRunId?: string | null;
  changesetId?: string | null;
  payload?: Record<string, unknown>;
}
const recorded: RecordedEvent[] = [];
const eventlog = {
  emit: async (e: RecordedEvent) => {
    recorded.push({
      type: e.type,
      dailyRunId: e.dailyRunId ?? null,
      changesetId: e.changesetId ?? null,
      payload: e.payload,
    });
  },
} as unknown as Eventlog;

const orchestrator = env.when(
  () => new Orchestrator({ connection: conn, eventlog, logger: pino({ level: 'silent' }) }),
);

interface Seed {
  organizationId: string;
  projectId: string;
  sourceRunId: string;
  sourceWorkflowRunId: string;
  changesetId: string;
}

async function seed(suffix: string): Promise<Seed> {
  const org = await prisma.organization.create({
    data: { slug: `${TEST_PREFIX}-${suffix}`, name: `Branch update ${suffix}` },
  });
  await prisma.runnerProfile.create({ data: { organizationId: org.id, kind: 'instance_builtin' } });
  process.env.MERGECREW_TRUSTED_ORG_IDS = [process.env.MERGECREW_TRUSTED_ORG_IDS, org.id]
    .filter(Boolean)
    .join(',');
  const project = await prisma.project.create({
    data: {
      organizationId: org.id,
      slug: 'p',
      name: 'P',
      graphProfile: 'careful',
      autoMergePullRequests: true,
    },
  });
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      // `out` would start another workflow after a normal run; an update must not.
      parsed: {
        lifecycle: {
          workflows: [
            { id: 'wf-1', agents: [], out: ['wf-2'] },
            { id: 'wf-2', agents: [], out: [] },
          ],
        },
        agents: {},
      } as any,
    },
  });
  const run = await prisma.dailyRun.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      lifecycleId: lifecycle.id,
      scheduledAt: new Date(),
      status: 'done',
    },
  });
  const wfr = await prisma.workflowRun.create({
    data: { organizationId: org.id, dailyRunId: run.id, workflowId: 'wf-1', status: 'done' },
  });
  const cs = await prisma.changeset.create({
    data: {
      id: `cs-${run.id.slice(0, 8)}`,
      organizationId: org.id,
      projectId: project.id,
      dailyRunId: run.id,
      workflowRunId: wfr.id,
      branch: `mergecrew/${run.id}`,
      title: 'Change sample output',
      status: 'pr_open',
      prNumber: 12,
      prUrl: 'https://github.com/acme/widgets/pull/12',
    },
  });
  return {
    organizationId: org.id,
    projectId: project.id,
    sourceRunId: run.id,
    sourceWorkflowRunId: wfr.id,
    changesetId: cs.id,
  };
}

function request(s: Seed, over: Partial<StartBranchUpdate> = {}): StartBranchUpdate {
  return {
    organizationId: s.organizationId,
    projectId: s.projectId,
    changesetId: s.changesetId,
    sourceRunId: s.sourceRunId,
    sourceWorkflowRunId: s.sourceWorkflowRunId,
    prNumber: 12,
    prUrl: 'https://github.com/acme/widgets/pull/12',
    branch: `mergecrew/${s.sourceRunId}`,
    baseBranch: 'main',
    previousHeadSha: 'a'.repeat(40),
    attempt: 1,
    why: 'conflicting',
    ...over,
  };
}

async function pendingStep(runId: string) {
  return prisma.agentStep.findFirst({
    where: { workflowRun: { dailyRunId: runId }, status: 'pending' },
  });
}

/** The runner's part: persist the step's output, then reply completed. */
async function complete(
  s: Seed,
  runId: string,
  step: { id: string; workflowRunId: string },
  output: unknown,
) {
  await prisma.agentStep.update({ where: { id: step.id }, data: { output: output as any } });
  await orchestrator.onStepReply({
    organizationId: s.organizationId,
    projectId: s.projectId,
    runId,
    workflowRunId: step.workflowRunId,
    stepId: step.id,
    credentialGeneration: await dispatchGenerationOf(prisma, step.id),
    outcome: { kind: 'completed', output: 'raw final message' },
  });
}

async function cleanup(organizationId: string) {
  await prisma.agentStep.deleteMany({ where: { organizationId } });
  await prisma.changeset.deleteMany({ where: { organizationId } });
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
  for (const s of seeds) await cleanup(s.organizationId).catch(() => {});
  await prisma.$disconnect();
  await conn.quit();
});

env.describe('branch update runs', () => {
  it('merges the base, re-reviews the new head, and ends approved', async () => {
    const s = await seed('happy');
    seeds.push(s);
    recorded.length = 0;

    const runId = await orchestrator.startBranchUpdate(request(s));
    expect(runId).toBeTruthy();
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: runId! } });
    expect(run.status).toBe('running');
    expect((run.metadata as any).branchUpdate).toMatchObject({
      changesetId: s.changesetId,
      sourceRunId: s.sourceRunId,
      workflowId: 'wf-1',
      attempt: 1,
    });
    expect(run.taskTitle).toBe('Update pull request #12 with main');
    expect(recorded.map((e) => e.type)).toEqual([
      'RUN_STARTED',
      'BRANCH_UPDATE_STARTED',
      'WORKFLOW_STARTED',
    ]);
    expect(recorded[1]).toMatchObject({ changesetId: s.changesetId, payload: { prNumber: 12 } });

    // One update per changeset at a time.
    expect(await orchestrator.startBranchUpdate(request(s))).toBeNull();

    const coder = await pendingStep(runId!);
    expect(coder).toMatchObject({ agentKind: 'Coder', graphNodeKey: 'branch_update' });
    expect((coder!.input as any).agentRef).toBe('coder');
    await complete(s, runId!, coder!, {
      branchUpdate: {
        pushed: true,
        headSha: 'b'.repeat(40),
        previousHeadSha: 'a'.repeat(40),
        conflicted: ['pins.txt'],
      },
    });

    const reviewer = await pendingStep(runId!);
    expect(reviewer).toMatchObject({ agentKind: 'Reviewer', graphNodeKey: 'branch_update' });
    await complete(s, runId!, reviewer!, {
      verdict: 'approve',
      reasoning: 'keeps both sides',
      requestedChanges: [],
    });

    const after = await prisma.dailyRun.findUniqueOrThrow({ where: { id: runId! } });
    expect(after.status).toBe('done');
    expect((after.metadata as any).branchUpdate.outcome).toEqual({
      pushed: true,
      headSha: 'b'.repeat(40),
      gaveUpReason: null,
      handedBack: false,
    });
    expect(recorded.map((e) => e.type)).not.toContain('BRANCH_UPDATE_GAVE_UP');
    // The PR's workflow `out` (wf-2) did not start.
    expect(await prisma.workflowRun.count({ where: { dailyRunId: runId! } })).toBe(1);
    // The run that opened the PR is untouched.
    const source = await prisma.dailyRun.findUniqueOrThrow({ where: { id: s.sourceRunId } });
    expect(source.status).toBe('done');
  });

  it('stops on PLAN_GAP without review and hands the PR back', async () => {
    const s = await seed('gap');
    seeds.push(s);
    recorded.length = 0;
    const runId = await orchestrator.startBranchUpdate(request(s));
    const coder = await pendingStep(runId!);
    await complete(s, runId!, coder!, {
      branchUpdate: {
        pushed: false,
        reason: 'plan_gap',
        previousHeadSha: 'a'.repeat(40),
        text: 'PLAN_GAP: both sides re-pinned sample-3',
      },
    });

    expect(await pendingStep(runId!)).toBeNull();
    const after = await prisma.dailyRun.findUniqueOrThrow({ where: { id: runId! } });
    expect(after.status).toBe('done');
    expect((after.metadata as any).branchUpdate.outcome).toMatchObject({
      pushed: false,
      gaveUpReason: 'plan_gap',
      handedBack: true,
    });
    const gap = recorded.find((e) => e.type === 'PLAN_GAP_REPORTED');
    expect(gap?.payload).toMatchObject({
      agentKind: 'Coder',
      text: 'PLAN_GAP: both sides re-pinned sample-3',
    });
    const gaveUp = recorded.find((e) => e.type === 'BRANCH_UPDATE_GAVE_UP');
    expect(gaveUp).toMatchObject({
      changesetId: s.changesetId,
      payload: { reason: 'plan_gap', handedBack: true, attemptsOnHead: 1 },
    });

    // A new update of the same head may start again only after the
    // auto-merge pass decides so; the orchestrator itself allows it.
    expect(await orchestrator.startBranchUpdate(request(s, { attempt: 2 }))).toBeTruthy();
  });

  it('records the base of a failing-CI update and hands it back on its first failure', async () => {
    const s = await seed('failing');
    seeds.push(s);
    recorded.length = 0;
    const runId = await orchestrator.startBranchUpdate(
      request(s, { why: 'behind_failing', baseSha: 'c'.repeat(40), failingChecks: ['ci / test'] }),
    );
    const run = await prisma.dailyRun.findUniqueOrThrow({ where: { id: runId! } });
    expect((run.metadata as any).branchUpdate).toMatchObject({
      why: 'behind_failing',
      baseSha: 'c'.repeat(40),
      failingChecks: ['ci / test'],
    });
    expect(run.taskGoal).toContain('fix what the base change broke');
    expect(recorded.find((e) => e.type === 'BRANCH_UPDATE_STARTED')?.payload).toMatchObject({
      why: 'behind_failing',
      baseSha: 'c'.repeat(40),
    });

    const coder = await pendingStep(runId!);
    await complete(s, runId!, coder!, {
      branchUpdate: { pushed: false, reason: 'checks_failed', previousHeadSha: 'a'.repeat(40) },
    });
    const after = await prisma.dailyRun.findUniqueOrThrow({ where: { id: runId! } });
    expect((after.metadata as any).branchUpdate.outcome).toMatchObject({
      pushed: false,
      gaveUpReason: 'checks_failed',
      handedBack: true,
    });
    expect(recorded.find((e) => e.type === 'BRANCH_UPDATE_GAVE_UP')?.payload).toMatchObject({
      reason: 'checks_failed',
      attemptsOnHead: 1,
      handedBack: true,
      why: 'behind_failing',
    });
  });

  it('loops back to the Coder when a reviewer asks for changes', async () => {
    const s = await seed('loop');
    seeds.push(s);
    const runId = await orchestrator.startBranchUpdate(request(s));
    const pushed = {
      branchUpdate: { pushed: true, headSha: 'b'.repeat(40), previousHeadSha: 'a'.repeat(40) },
    };
    await complete(s, runId!, (await pendingStep(runId!))!, pushed);
    await complete(s, runId!, (await pendingStep(runId!))!, {
      verdict: 'request_changes',
      reasoning: 'dropped an import',
      requestedChanges: ['keep both imports'],
    });
    const coder2 = await pendingStep(runId!);
    expect(coder2).toMatchObject({ agentKind: 'Coder', graphNodeKey: 'branch_update' });
  });

  it('does not start while the project is paused', async () => {
    const s = await seed('paused');
    seeds.push(s);
    await prisma.project.update({ where: { id: s.projectId }, data: { runsPausedAt: new Date() } });
    expect(await orchestrator.startBranchUpdate(request(s))).toBeNull();
  });
});
