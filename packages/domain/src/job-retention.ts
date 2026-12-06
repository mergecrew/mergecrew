/**
 * How long Redis keeps finished step jobs (runner.step.instance) and step
 * replies (orchestrator.step-reply). Postgres holds every step's result;
 * the jobs are only needed while in flight and briefly after, for
 * debugging. Kept by age as well as count so a busy day can't fill Redis.
 */
export const STEP_JOB_RETENTION = {
  removeOnComplete: { age: 60 * 60, count: 200 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 500 },
} as const;

/** Entries kept in a step queue's events stream (BullMQ's default is 10,000). */
export const STEP_QUEUE_EVENTS_MAX_LEN = 1000;
