import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { AUTO_MERGE_JOB, autoMergeIntervalMs, autoMergeTick } from '../src/auto-merge-tick.js';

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

describe('auto-merge tick', () => {
  it('defaults to every 2 minutes and ignores bad values', () => {
    expect(autoMergeIntervalMs({})).toBe(2 * 60_000);
    expect(autoMergeIntervalMs({ WORKER_CRON_AUTO_MERGE_MIN: '5' })).toBe(5 * 60_000);
    expect(autoMergeIntervalMs({ WORKER_CRON_AUTO_MERGE_MIN: '0' })).toBe(2 * 60_000);
    expect(autoMergeIntervalMs({ WORKER_CRON_AUTO_MERGE_MIN: 'x' })).toBe(2 * 60_000);
  });

  it('enqueues one job per opted-in project with a per-slot job id', async () => {
    const queue = fakeQueue();
    const interval = 2 * 60_000;
    const now = new Date(Date.UTC(2026, 0, 1, 10, 0, 30));
    const slot = Math.floor(now.getTime() / interval);
    const n = await autoMergeTick({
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
    expect(queue.jobs.map((j) => j.name)).toEqual([AUTO_MERGE_JOB, AUTO_MERGE_JOB]);
    expect(queue.jobs[0]?.data).toEqual({ organizationId: 'org-1', projectId: 'proj-1' });
    expect(queue.jobs[0]?.opts?.jobId).toBe(`auto-merge:proj-1:${slot}`);
    expect(queue.jobs[1]?.opts?.jobId).toBe(`auto-merge:proj-2:${slot}`);
  });

  it('reuses the job id within a slot and changes it in the next one', async () => {
    const interval = 2 * 60_000;
    const t0 = new Date(Date.UTC(2026, 0, 1, 10, 0, 10));
    const ids: unknown[] = [];
    for (const now of [t0, new Date(t0.getTime() + 30_000), new Date(t0.getTime() + interval)]) {
      const queue = fakeQueue();
      await autoMergeTick({
        queue,
        logger,
        now,
        intervalMs: interval,
        listProjects: async () => [{ organizationId: 'org-1', projectId: 'proj-1' }],
      });
      ids.push(queue.jobs[0]?.opts?.jobId);
    }
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('enqueues nothing when no project opted in', async () => {
    const queue = fakeQueue();
    expect(await autoMergeTick({ queue, logger, listProjects: async () => [] })).toBe(0);
    expect(queue.jobs).toEqual([]);
  });
});
