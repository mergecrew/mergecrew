/**
 * Step writes bound to one dispatch.
 *
 * Every dispatch of an agent step (first dispatch, heartbeat re-dispatch,
 * resume after a pause) bumps `agent_steps.credential_generation`
 * (`issueStepDispatch` in step-credential.ts) and hands that value to the
 * runner with the job. Everything the runner writes about the step (its
 * status, output, token and cost totals, transcript, heartbeat, the
 * orchestrator's handling of its reply) goes through the helpers below,
 * which only touch the row while its generation is still the writer's.
 *
 * Once a step has been dispatched again, the previous runner's writes
 * match no row and are dropped, so a runner that is still alive after a
 * re-dispatch cannot fail, finish or otherwise change the step the new
 * dispatch is running. The check is part of the UPDATE itself, so there
 * is no window between reading the generation and writing.
 */
import type { Prisma } from '@prisma/client';
import type { Tx } from './client.js';
import { STEP_CREDENTIAL_PREFIX } from './step-credential.js';

/** One dispatch of a step: the step and the generation its runner holds. */
export interface StepDispatch {
  stepId: string;
  generation: number;
}

/** Thrown by the runner when the step it is running has been dispatched again. */
export class StepSupersededError extends Error {
  constructor(
    readonly stepId: string,
    readonly generation: number,
  ) {
    super(
      `step ${stepId} was dispatched again; this runner's dispatch (${generation}) is no longer current`,
    );
    this.name = 'StepSupersededError';
  }
}

/**
 * The generation in a step credential's claims, read without checking the
 * signature (the runner doesn't hold the key). Only for a runner reading
 * its own job; the API verifies credentials with `verifyStepCredential`.
 */
export function stepCredentialGeneration(token: unknown): number | undefined {
  if (typeof token !== 'string' || !token.startsWith(STEP_CREDENTIAL_PREFIX)) return undefined;
  const body = token.slice(STEP_CREDENTIAL_PREFIX.length).split('.')[0] ?? '';
  try {
    const g = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))?.g;
    return Number.isSafeInteger(g) && g >= 0 ? g : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The generation a runner job (or the reply built from it) belongs to:
 * the job's `credentialGeneration`, else the one signed into its
 * `stepCredential` (jobs from an orchestrator that only sent the
 * credential), else 0, the generation of a step that was never
 * dispatched with one (steps queued before generations existed).
 */
export function dispatchGeneration(job: {
  credentialGeneration?: unknown;
  stepCredential?: unknown;
}): number {
  const g = job.credentialGeneration;
  if (typeof g === 'number' && Number.isSafeInteger(g) && g >= 0) return g;
  return stepCredentialGeneration(job.stepCredential) ?? 0;
}

/**
 * Update the step only if `dispatch` is still its current dispatch (and,
 * with `onlyIfStatus`, only while the step has that status). Returns
 * false (and changes nothing) otherwise, e.g. when the step has been
 * dispatched again since. Use inside `withTenant(organizationId, …)`.
 */
export async function updateStepIfCurrent(
  tx: Pick<Tx, 'agentStep'>,
  dispatch: StepDispatch,
  data: Prisma.AgentStepUpdateManyMutationInput,
  onlyIfStatus?: string,
): Promise<boolean> {
  const r = await tx.agentStep.updateMany({
    where: {
      id: dispatch.stepId,
      credentialGeneration: dispatch.generation,
      ...(onlyIfStatus !== undefined ? { status: onlyIfStatus } : {}),
    },
    data,
  });
  return r.count > 0;
}

/**
 * True when `dispatch` is the step's current dispatch. It locks the step
 * row until the transaction ends (a no-op write), so a re-dispatch, which
 * bumps the generation on the same row, waits until the caller's other
 * writes in this transaction have committed. Use it to guard writes to
 * other tables that belong to the step (model turns, tool calls, gate
 * pauses).
 */
export async function lockStepIfCurrent(
  tx: Pick<Tx, 'agentStep'>,
  dispatch: StepDispatch,
): Promise<boolean> {
  return updateStepIfCurrent(tx, dispatch, { credentialGeneration: dispatch.generation });
}
