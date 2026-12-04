import type { Prisma } from '@prisma/client';

/**
 * The order runs take queued tasks in: the tracker's priority order first
 * (`queueRank`, lowest first), then everything unranked, oldest first.
 * Every "next queued task" read uses it, so a run, Run now's task list
 * and "run the next N" agree.
 */
export const QUEUED_TASK_ORDER: Prisma.IntentInboxItemOrderByWithRelationInput[] = [
  { queueRank: { sort: 'asc', nulls: 'last' } },
  { createdAt: 'asc' },
];
