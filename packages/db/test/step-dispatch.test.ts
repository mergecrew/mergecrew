/**
 * Step writes bound to one dispatch (step-dispatch.ts). Once a step is
 * dispatched again, the previous dispatch's writes change nothing: not
 * the status, the output, the token / cost totals or the transcript.
 * The current dispatch's writes apply as before.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { buildClientForUrl } from '../src/client.js';
import { issueStepDispatch, signStepCredential } from '../src/step-credential.js';
import {
  dispatchGeneration,
  lockStepIfCurrent,
  stepCredentialGeneration,
  updateStepIfCurrent,
} from '../src/step-dispatch.js';

describe('dispatch generation of a runner job', () => {
  const credential = signStepCredential(
    {
      stepId: 's1',
      organizationId: 'o1',
      projectId: 'p1',
      generation: 7,
      expiresAt: Date.now() + 60_000,
    },
    Buffer.from('k'.repeat(40)),
  );

  it('prefers the job field, then the credential claims, then 0', () => {
    expect(dispatchGeneration({ credentialGeneration: 4, stepCredential: credential })).toBe(4);
    expect(dispatchGeneration({ stepCredential: credential })).toBe(7);
    expect(dispatchGeneration({})).toBe(0);
    expect(dispatchGeneration({ credentialGeneration: 0 })).toBe(0);
  });

  it('ignores values that are not a generation', () => {
    expect(dispatchGeneration({ credentialGeneration: -1 })).toBe(0);
    expect(dispatchGeneration({ credentialGeneration: 1.5 })).toBe(0);
    expect(dispatchGeneration({ credentialGeneration: '3', stepCredential: credential })).toBe(7);
    expect(stepCredentialGeneration('mca_org_abc')).toBeUndefined();
    expect(stepCredentialGeneration('mcs1.!!!.sig')).toBeUndefined();
    expect(stepCredentialGeneration(undefined)).toBeUndefined();
  });
});

const hasDb = Boolean(process.env.DATABASE_URL);
const prisma = hasDb ? buildClientForUrl(process.env.DATABASE_URL!) : (null as never);
const PREFIX = `step-dispatch-${Date.now()}`;
const orgs: string[] = [];

async function seedStep(slug: string) {
  const org = await prisma.organization.create({ data: { slug: `${PREFIX}-${slug}`, name: slug } });
  orgs.push(org.id);
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P' },
  });
  const lifecycle = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: { lifecycle: { workflows: [] }, agents: {} } as any,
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
  const wfr = await prisma.workflowRun.create({
    data: { organizationId: org.id, dailyRunId: run.id, workflowId: 'wf', status: 'running' },
  });
  const step = await prisma.agentStep.create({
    data: {
      organizationId: org.id,
      workflowRunId: wfr.id,
      agentKind: 'Coder',
      agentInstanceId: '00000000-0000-4000-a000-000000000001',
      status: 'running',
      input: { agentRef: 'coder' } as any,
      startedAt: new Date(),
      heartbeatAt: new Date(),
    },
  });
  return { organizationId: org.id, projectId: project.id, stepId: step.id };
}

afterAll(async () => {
  if (!hasDb) return;
  for (const id of orgs) {
    await prisma.agentStep.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.organization.delete({ where: { id } }).catch(() => {});
  }
  await prisma.$disconnect();
});

describe.skipIf(!hasDb)('step writes after a re-dispatch', () => {
  it('a stale dispatch changes nothing; the current one writes as before', async () => {
    const s = await seedStep('stale');
    const first = await issueStepDispatch(prisma, { ...s, executor: 'local' }, {});
    const second = await issueStepDispatch(prisma, { ...s, executor: 'local' }, {});
    expect(first.credentialGeneration).toBe(1);
    expect(second.credentialGeneration).toBe(2);
    // No key configured: no credential, but the generation still moves.
    expect(second.stepCredential).toBeUndefined();

    const stale = { stepId: s.stepId, generation: first.credentialGeneration };
    const current = { stepId: s.stepId, generation: second.credentialGeneration };
    const before = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });

    // Status, output, cost totals and transcript, as the runner and the
    // orchestrator's reply handler write them.
    for (const data of [
      {
        status: 'failed',
        failureReason: 'runner_threw: old runner',
        finishedAt: new Date(),
        heartbeatAt: null,
      },
      { status: 'done', finishedAt: new Date() },
      { output: { verdict: 'approve' } as any },
      {
        totalInputTokens: { increment: 1000 },
        totalOutputTokens: { increment: 100 },
        totalUsdEstimate: { increment: 1.25 },
      },
      { transcriptUrl: 'file:///old.json' },
      { heartbeatAt: new Date(Date.now() + 60_000) },
    ]) {
      expect(await updateStepIfCurrent(prisma, stale, data)).toBe(false);
    }
    expect(await lockStepIfCurrent(prisma, stale)).toBe(false);
    const after = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });
    expect(after).toEqual({ ...before, credentialGeneration: 2 });

    expect(await lockStepIfCurrent(prisma, current)).toBe(true);
    expect(
      await updateStepIfCurrent(prisma, current, {
        totalUsdEstimate: { increment: 0.5 },
        output: { verdict: 'approve' } as any,
        transcriptUrl: 'file:///current.json',
      }),
    ).toBe(true);
    expect(
      await updateStepIfCurrent(
        prisma,
        current,
        { status: 'done', finishedAt: new Date() },
        'running',
      ),
    ).toBe(true);
    const done = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });
    expect(done).toMatchObject({
      status: 'done',
      output: { verdict: 'approve' },
      transcriptUrl: 'file:///current.json',
      credentialGeneration: 2,
    });
    expect(Number(done.totalUsdEstimate)).toBe(0.5);
    // The status condition: a done step isn't failed by a late error path.
    expect(await updateStepIfCurrent(prisma, current, { status: 'failed' }, 'running')).toBe(false);
  });

  it('a re-dispatch waits for a current-dispatch transaction holding the step', async () => {
    const s = await seedStep('lock');
    const { credentialGeneration } = await issueStepDispatch(
      prisma,
      { ...s, executor: 'local' },
      {},
    );
    const dispatch = { stepId: s.stepId, generation: credentialGeneration };

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const writer = prisma.$transaction(
      async (tx) => {
        expect(await lockStepIfCurrent(tx, dispatch)).toBe(true);
        locked();
        await held;
        // Still current inside the transaction, so this lands.
        return updateStepIfCurrent(tx, dispatch, { output: { from: 'current' } as any });
      },
      { timeout: 10_000 },
    );
    await isLocked;
    let redispatched = false;
    const redispatch = issueStepDispatch(prisma, { ...s, executor: 'local' }, {}).then((r) => {
      redispatched = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(redispatched).toBe(false);
    release();
    expect(await writer).toBe(true);
    expect((await redispatch).credentialGeneration).toBe(credentialGeneration + 1);
    // After the re-dispatch, the earlier dispatch is stale.
    expect(await updateStepIfCurrent(prisma, dispatch, { output: { from: 'stale' } as any })).toBe(
      false,
    );
    const row = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });
    expect(row.output).toEqual({ from: 'current' });
  });
});
