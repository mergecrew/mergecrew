/**
 * The runner's writes about the step it is running, bound to the job's
 * dispatch (see @mergecrew/db step-dispatch).
 *
 * Each dispatch of a step carries the step's `credential_generation`.
 * Every write here only lands while that generation is still the step's,
 * so once the step has been dispatched again (heartbeat re-dispatch,
 * resume after a pause) this runner can no longer change its status,
 * output, token and cost totals, transcript, tool-call log or gates. The
 * first write that finds the step dispatched again calls `onSuperseded`
 * (runStep aborts the agent loop), and `assertCurrent` throws
 * StepSupersededError so the job ends without a reply.
 */
import type { Logger } from 'pino';
import {
  StepSupersededError,
  lockStepIfCurrent,
  updateStepIfCurrent,
  withTenant,
  type StepDispatch,
  type Tx,
} from '@mergecrew/db';

export type StepUpdate = Parameters<typeof updateStepIfCurrent>[2];

export interface StepWriter {
  readonly dispatch: StepDispatch;
  /** True once a write found the step dispatched again. */
  readonly superseded: boolean;
  /** Update the step row; false (nothing written) once superseded. */
  write(data: StepUpdate): Promise<boolean>;
  /**
   * Run `fn` in one transaction that holds the step row, only while this
   * dispatch is current; null (nothing written) once superseded. For
   * writes to other tables that belong to the step.
   */
  whileCurrent<T>(fn: (tx: Tx) => Promise<T>): Promise<T | null>;
  /** Throws StepSupersededError once the step has been dispatched again. */
  assertCurrent(): Promise<void>;
  /** Called once, when the step is found dispatched again. */
  onSuperseded(fn: () => void): void;
}

export function stepWriter(opts: {
  organizationId: string;
  dispatch: StepDispatch;
  logger?: Pick<Logger, 'warn'>;
}): StepWriter {
  const { organizationId, dispatch, logger } = opts;
  let superseded = false;
  let listener: (() => void) | undefined;
  const mark = () => {
    if (superseded) return;
    superseded = true;
    logger?.warn(
      { stepId: dispatch.stepId, generation: dispatch.generation },
      'step dispatched again; this runner stops writing to it',
    );
    listener?.();
  };
  const whileCurrent = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T | null> => {
    const result = await withTenant(organizationId, async (tx) => {
      if (!(await lockStepIfCurrent(tx, dispatch))) return { current: false as const };
      return { current: true as const, value: await fn(tx) };
    });
    if (!result.current) {
      mark();
      return null;
    }
    return result.value;
  };
  return {
    dispatch,
    get superseded() {
      return superseded;
    },
    async write(data) {
      const current = await withTenant(organizationId, (tx) =>
        updateStepIfCurrent(tx, dispatch, data),
      );
      if (!current) mark();
      return current;
    },
    whileCurrent,
    async assertCurrent() {
      if (!superseded) await whileCurrent(async () => undefined);
      if (superseded) throw new StepSupersededError(dispatch.stepId, dispatch.generation);
    },
    onSuperseded(fn) {
      listener = fn;
      if (superseded) fn();
    },
  };
}
