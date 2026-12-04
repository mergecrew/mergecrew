jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({ getGitHubAppCredentials: jest.fn(() => null) }));

/**
 * The runs list and its summary run several queries per request. Inside
 * one `withTenant` transaction they must run one at a time: pg warns about
 * a second query on a client while one is in flight, and pg 9 rejects it
 * (#902).
 */
import { RunService } from '../src/modules/run/run.service';
import type { EventlogService } from '../src/common/eventlog.service';
import type { QueueService } from '../src/common/queue.service';
import type { TelemetryService } from '../src/common/telemetry.service';
import { ORG_A, fakeTenant, serialTxPrisma } from './helpers';

const RUN = '44444444-4444-4444-8444-444444444444';

function setup() {
  const tx = {
    project: { findFirst: jest.fn(async () => ({ id: 'p-a', connectedRepo: null })) },
    dailyRun: {
      findMany: jest.fn(async () => [
        {
          id: RUN,
          status: 'done',
          taskTitle: 'Add a CSV export',
          taskGoal: null,
          metadata: { manual: true },
          scheduledAt: new Date('2026-01-01T10:00:00Z'),
          startedAt: new Date('2026-01-01T10:00:05Z'),
          finishedAt: new Date('2026-01-01T10:10:05Z'),
          workflowRuns: [
            {
              steps: [
                {
                  id: 's1',
                  agentKind: 'Planner',
                  status: 'done',
                  failureReason: null,
                  startedAt: null,
                },
              ],
            },
          ],
          changesets: [],
          intentsPicked: [],
        },
      ]),
      count: jest.fn(async () => 1),
      groupBy: jest.fn(async () => [{ status: 'done', _count: { _all: 1 } }]),
    },
    llmInvocation: {
      groupBy: jest.fn(async () => [
        {
          runId: RUN,
          _sum: {
            usdEstimate: '0.5',
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          _count: { _all: 2 },
        },
      ]),
      aggregate: jest.fn(async () => ({ _sum: { usdEstimate: '0.5' } })),
    },
    toolCall: { groupBy: jest.fn(async () => []) },
    agentStep: { findMany: jest.fn(async () => []) },
  };
  const { prisma, overlaps } = serialTxPrisma(tx);
  const svc = new RunService(
    prisma,
    fakeTenant({ organizationId: ORG_A, role: 'viewer' }),
    { get: () => ({ add: jest.fn(async () => ({})) }) } as unknown as QueueService,
    { pubsubHandle: () => ({}), eventlog: {} } as unknown as EventlogService,
    { emit: jest.fn() } as unknown as TelemetryService,
  );
  return { svc, tx, overlaps };
}

describe('RunService.list', () => {
  it('never runs two queries at once on one transaction', async () => {
    const { svc, tx, overlaps } = setup();
    const out = await svc.list('web', {});
    expect(out.total).toBe(1);
    expect(out.items[0]).toMatchObject({
      id: RUN,
      title: 'Add a CSV export',
      totalUsdEstimate: 0.5,
    });
    expect(out.summary).toMatchObject({ runs: 1, byStatus: { done: 1 }, spentAllTimeUsd: 0.5 });
    // The list, its count and every summary query all ran.
    expect(tx.dailyRun.findMany).toHaveBeenCalledTimes(1);
    expect(tx.dailyRun.count).toHaveBeenCalledTimes(2);
    expect(tx.llmInvocation.aggregate).toHaveBeenCalledTimes(2);
    expect(overlaps).toEqual([]);
  });
});
