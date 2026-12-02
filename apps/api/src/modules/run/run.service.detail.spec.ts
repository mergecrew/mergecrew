// run.service imports the GitHub adapter (runs list PR states); stub it so
// jest doesn't load the ESM-only Octokit packages.
jest.mock('@mergecrew/adapters-vcs', () => ({
  getGitHubAppCredentials: jest.fn(() => null),
  createBoundGitHubProvider: jest.fn(),
}));

import { RunService } from './run.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

function makeService(intent: unknown) {
  const intentFind = jest.fn(async () => intent);
  const tx = {
    dailyRun: { findFirst: async () => ({ id: 'r1', status: 'done', metadata: {} }) },
    workflowRun: { findMany: async () => [{ id: 'w1', workflowId: 'multi-agent' }] },
    agentStep: {
      findMany: async () => [{ id: 's1', workflowRunId: 'w1', totalUsdEstimate: '0.5' }],
    },
    modelTurn: { findMany: async () => [{ agentStepId: 's1', usdEstimate: '0.25' }] },
    toolCall: { findMany: async () => [{ agentStepId: 's1', skillName: 'repo.read_file' }] },
    intentInboxItem: { findFirst: intentFind },
  };
  const prisma = {
    withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx),
  } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  return { svc: new RunService(prisma, tenant, {} as any, {} as any, {} as any), intentFind };
}

describe('RunService.detail', () => {
  it('includes the task the run picked up, scoped to the tenant', async () => {
    const { svc, intentFind } = makeService({
      id: 'i1',
      body: 'Fix the cart total',
      sourceKey: null,
    });
    const out = await svc.detail('r1', 'shop');
    expect(out.intent).toEqual({ id: 'i1', body: 'Fix the cart total', sourceKey: null });
    expect((intentFind.mock.calls[0] as any)[0].where).toEqual({
      pickedUpRunId: 'r1',
      organizationId: ORG_ID,
    });
    expect(out.workflows[0]!.agentSteps[0]).toMatchObject({
      totalUsdEstimate: 0.5,
      modelTurns: [{ usdEstimate: 0.25 }],
    });
  });

  it('returns a null intent when the run had no task', async () => {
    const { svc } = makeService(null);
    expect((await svc.detail('r1', 'shop')).intent).toBeNull();
  });
});
