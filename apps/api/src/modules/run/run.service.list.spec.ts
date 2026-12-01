import { RunService } from './run.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

function makeService(rows: unknown[]) {
  const findMany = jest.fn(async () => rows);
  const tx = {
    project: { findFirst: async () => ({ id: 'p1', slug: 'claudevan' }) },
    dailyRun: { findMany, count: async () => rows.length },
  };
  const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  return { svc: new RunService(prisma, tenant, {} as any, {} as any, {} as any), findMany };
}

describe('RunService.list', () => {
  it('reports each run’s spend, PRs, branch and trigger', async () => {
    const { svc } = makeService([
      {
        id: 'r1',
        status: 'done',
        metadata: { manual: false },
        workflowRuns: [{ steps: [{ totalUsdEstimate: '1.25' }, { totalUsdEstimate: '0.50' }] }, { steps: [{ totalUsdEstimate: '0.25' }] }],
        changesets: [{ prUrl: 'https://github.com/o/r/pull/2', branch: 'mergecrew/r1' }, { prUrl: null, branch: 'mergecrew/r1-b' }],
      },
      { id: 'r2', status: 'failed', metadata: { manual: true }, workflowRuns: [], changesets: [] },
    ]);
    const { items, total } = await svc.list('claudevan', {});
    expect(total).toBe(2);
    expect(items[0]).toMatchObject({ id: 'r1', totalUsdEstimate: 2, prCount: 1, branch: 'mergecrew/r1', trigger: 'scheduled' });
    expect(items[0]).not.toHaveProperty('workflowRuns');
    expect(items[1]).toMatchObject({ totalUsdEstimate: 0, prCount: 0, branch: null, trigger: 'manual' });
  });

  it('filters by a known status and ignores unknown ones', async () => {
    const { svc, findMany } = makeService([]);
    await svc.list('claudevan', { status: 'failed' });
    expect((findMany.mock.calls[0] as any)[0].where).toMatchObject({ status: 'failed' });
    await svc.list('claudevan', { status: 'bogus' });
    expect((findMany.mock.calls[1] as any)[0].where).not.toHaveProperty('status');
  });
});
