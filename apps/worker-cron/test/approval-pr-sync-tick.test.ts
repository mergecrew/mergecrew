import { describe, expect, it } from 'vitest';
import pino from 'pino';
import {
  APPROVAL_PR_SYNC_JOB,
  approvalPrSyncIntervalMs,
  approvalPrSyncTick,
} from '../src/approval-pr-sync-tick.js';

const logger = pino({ level: 'silent' });

function fakeQueue() {
  const jobs: Array<{ name: string; data: unknown; opts?: Record<string, unknown> }> = [];
  return {
    jobs,
    async add(name: string, data: unknown, opts?: Record<string, unknown>) {
      jobs.push({ name, data, opts });
    },
  };
}

describe('approval-pr-sync tick', () => {
  it('defaults to every 10 minutes and ignores bad values', () => {
    expect(approvalPrSyncIntervalMs({})).toBe(10 * 60_000);
    expect(approvalPrSyncIntervalMs({ WORKER_CRON_APPROVAL_PR_SYNC_MIN: '3' })).toBe(3 * 60_000);
    expect(approvalPrSyncIntervalMs({ WORKER_CRON_APPROVAL_PR_SYNC_MIN: '0' })).toBe(10 * 60_000);
    expect(approvalPrSyncIntervalMs({ WORKER_CRON_APPROVAL_PR_SYNC_MIN: 'x' })).toBe(10 * 60_000);
  });

  it('enqueues one job per project with a per-slot job id', async () => {
    const queue = fakeQueue();
    const interval = 10 * 60_000;
    const now = new Date(Date.UTC(2026, 0, 1, 10, 3, 0));
    const slot = Math.floor(now.getTime() / interval);
    const n = await approvalPrSyncTick({
      queue,
      logger,
      now,
      intervalMs: interval,
      listProjects: async () => [
        { organizationId: 'org-1', projectId: 'proj-1' },
        { organizationId: 'org-2', projectId: 'proj-2' },
      ],
    });
    expect(n).toBe(2);
    expect(queue.jobs.map((j) => j.name)).toEqual([APPROVAL_PR_SYNC_JOB, APPROVAL_PR_SYNC_JOB]);
    expect(queue.jobs[0]?.data).toEqual({ organizationId: 'org-1', projectId: 'proj-1' });
    expect(queue.jobs[0]?.opts?.jobId).toBe(`approval-pr-sync:proj-1:${slot}`);
    expect(queue.jobs[1]?.opts?.jobId).toBe(`approval-pr-sync:proj-2:${slot}`);
  });

  it('enqueues nothing when no project has an open approval on a PR', async () => {
    const queue = fakeQueue();
    expect(await approvalPrSyncTick({ queue, logger, listProjects: async () => [] })).toBe(0);
    expect(queue.jobs).toEqual([]);
  });
});
