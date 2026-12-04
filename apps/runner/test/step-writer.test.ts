/**
 * A runner whose step was dispatched again can no longer change it.
 *
 * After a heartbeat re-dispatch the previous runner may still be alive.
 * Its writes (status, output, token and cost totals, transcript,
 * tool-call log, gates, the BYO dispatch token, a runWhen skip) must
 * change nothing; the current dispatch's writes land as before. Against
 * a real database; skipped without DATABASE_URL.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  StepSupersededError,
  buildClientForUrl,
  issueStepDispatch,
  withTenant,
} from '@mergecrew/db';
import type { Eventlog } from '@mergecrew/eventlog';
import { stepWriter } from '../src/step-writer.js';
import { clearDispatchToken, registerDispatchToken } from '../src/agent-tokens.js';
import { skipStepForRunWhen } from '../src/run-gates.js';

const hasDb = !!process.env.DATABASE_URL;
const prisma = hasDb ? buildClientForUrl(process.env.DATABASE_URL!) : (null as never);
const PREFIX = `step-writer-${Date.now()}`;
const orgs: string[] = [];
const eventlog = { emit: vi.fn(async () => undefined) } as unknown as Eventlog;
const silent = { warn: () => undefined };

async function seed(slug: string) {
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
      agentKind: 'Reviewer',
      agentInstanceId: '00000000-0000-4000-a000-000000000001',
      status: 'running',
      input: { agentRef: 'reviewer' } as any,
      startedAt: new Date(),
      heartbeatAt: new Date(),
    },
  });
  const s = {
    organizationId: org.id,
    projectId: project.id,
    runId: run.id,
    workflowRunId: wfr.id,
    stepId: step.id,
  };
  // Dispatched twice: generation 1 is the old runner, 2 the current one.
  const dispatch = () =>
    withTenant(org.id, (tx) => issueStepDispatch(tx, { ...s, executor: 'local' }, {}));
  const old = { stepId: step.id, generation: (await dispatch()).credentialGeneration };
  const current = { stepId: step.id, generation: (await dispatch()).credentialGeneration };
  return { ...s, old, current };
}

afterAll(async () => {
  if (!hasDb) return;
  for (const id of orgs) {
    await prisma.toolCall.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.agentStep.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.organization.delete({ where: { id } }).catch(() => {});
  }
  await prisma.$disconnect();
});

describe.skipIf(!hasDb)('runner writes after a re-dispatch', () => {
  it("the old runner's writes change nothing, stop it once, and end it", async () => {
    const s = await seed('old');
    const before = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });
    const writer = stepWriter({
      organizationId: s.organizationId,
      dispatch: s.old,
      logger: silent,
    });
    const onSuperseded = vi.fn();
    writer.onSuperseded(onSuperseded);

    expect(await writer.write({ heartbeatAt: new Date(Date.now() + 60_000) })).toBe(false);
    expect(writer.superseded).toBe(true);
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    for (const data of [
      {
        status: 'failed',
        failureReason: 'runner_threw: old',
        finishedAt: new Date(),
        heartbeatAt: null,
      },
      { output: { verdict: 'request_changes' } as any },
      { totalUsdEstimate: { increment: 3 }, totalInputTokens: { increment: 1000 } },
      { transcriptUrl: 'file:///old.json' },
    ]) {
      expect(await writer.write(data)).toBe(false);
    }
    // Tool-call log (and gates, which use the same path).
    const logged = await writer.whileCurrent((tx) =>
      tx.toolCall.create({
        data: {
          organizationId: s.organizationId,
          agentStepId: s.stepId,
          sequence: 1,
          skillName: 'repo.read_file',
          input: {} as any,
          isError: false,
          startedAt: new Date(),
          finishedAt: new Date(),
          sideEffectClass: 'read',
        },
      }),
    );
    expect(logged).toBeNull();
    await expect(writer.assertCurrent()).rejects.toBeInstanceOf(StepSupersededError);
    expect(onSuperseded).toHaveBeenCalledTimes(1);

    expect(await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } })).toEqual(before);
    expect(await prisma.toolCall.count({ where: { agentStepId: s.stepId } })).toBe(0);
  });

  it("the current runner's writes land", async () => {
    const s = await seed('current');
    const writer = stepWriter({
      organizationId: s.organizationId,
      dispatch: s.current,
      logger: silent,
    });
    expect(await writer.write({ totalUsdEstimate: { increment: 0.75 } })).toBe(true);
    expect(
      await writer.write({
        output: { verdict: 'approve' } as any,
        transcriptUrl: 'file:///new.json',
      }),
    ).toBe(true);
    const logged = await writer.whileCurrent(async (tx) => {
      await tx.toolCall.create({
        data: {
          organizationId: s.organizationId,
          agentStepId: s.stepId,
          sequence: 1,
          skillName: 'repo.read_file',
          input: {} as any,
          isError: false,
          startedAt: new Date(),
          finishedAt: new Date(),
          sideEffectClass: 'read',
        },
      });
      return true;
    });
    expect(logged).toBe(true);
    await expect(writer.assertCurrent()).resolves.toBeUndefined();
    expect(
      await writer.write({
        status: 'failed',
        failureReason: 'tests failed',
        finishedAt: new Date(),
      }),
    ).toBe(true);
    expect(writer.superseded).toBe(false);
    const row = await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } });
    expect(row).toMatchObject({
      status: 'failed',
      failureReason: 'tests failed',
      output: { verdict: 'approve' },
      transcriptUrl: 'file:///new.json',
    });
    expect(Number(row.totalUsdEstimate)).toBe(0.75);
    expect(await prisma.toolCall.count({ where: { agentStepId: s.stepId } })).toBe(1);
  });

  it("the old runner can't replace or clear the current dispatch token", async () => {
    const s = await seed('token');
    await registerDispatchToken(s.organizationId, s.current);
    const { dispatchTokenHash } = await prisma.agentStep.findUniqueOrThrow({
      where: { id: s.stepId },
    });
    expect(dispatchTokenHash).toBeTruthy();

    await expect(registerDispatchToken(s.organizationId, s.old)).rejects.toBeInstanceOf(
      StepSupersededError,
    );
    await clearDispatchToken(s.organizationId, s.old);
    expect(
      (await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } })).dispatchTokenHash,
    ).toBe(dispatchTokenHash);

    await clearDispatchToken(s.organizationId, s.current);
    expect(
      (await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } })).dispatchTokenHash,
    ).toBeNull();
  });

  it('only the current runner records a runWhen skip', async () => {
    const s = await seed('skip');
    const args = {
      organizationId: s.organizationId,
      projectId: s.projectId,
      runId: s.runId,
      workflowRunId: s.workflowRunId,
      stepId: s.stepId,
      agentRef: 'reviewer',
      agentDef: { kind: 'Reviewer' } as any,
      decision: { run: false, reason: 'no matching paths' } as any,
      eventlog,
    };
    await expect(
      skipStepForRunWhen({ ...args, credentialGeneration: s.old.generation }),
    ).rejects.toBeInstanceOf(StepSupersededError);
    expect(
      (await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } })).output,
    ).toBeNull();

    await expect(
      skipStepForRunWhen({ ...args, credentialGeneration: s.current.generation }),
    ).resolves.toMatchObject({ kind: 'completed' });
    expect(
      (await prisma.agentStep.findUniqueOrThrow({ where: { id: s.stepId } })).output,
    ).toMatchObject({
      skipped: true,
      verdict: 'approve',
    });
  });
});
