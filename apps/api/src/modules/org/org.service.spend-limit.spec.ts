import { ValidationError } from '@mergecrew/domain';
import { OrgService } from './org.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

/** OrgService over an in-memory org row and month-to-date spend. */
function makeService(row: { monthlySpendCapUsd: number | null; monthlySpendCapDisabledAt: Date | null }, spent = 0) {
  const org = { ...row };
  const audit: any[] = [];
  const created: any[] = [];
  const tx = {
    organization: {
      findUnique: async () => ({ ...org }),
      update: async (args: any) => {
        Object.assign(org, args.data);
        return { ...org };
      },
      create: async (args: any) => {
        created.push(args.data);
        return { id: ORG_ID, ...args.data };
      },
    },
    llmInvocation: { aggregate: async () => ({ _sum: { usdEstimate: spent } }) },
    auditLogEntry: { create: async (args: any) => void audit.push(args.data) },
    membership: { create: async () => ({}), count: async () => 0 },
    runnerProfile: { create: async () => ({}) },
  };
  const run = async (_id: string | ((db: any) => Promise<unknown>), fn?: (db: any) => Promise<unknown>) =>
    (fn ?? (_id as (db: any) => Promise<unknown>))(tx);
  const prisma = { withTenant: run, withSystem: run } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID, userId: 'u1' }) } as any;
  const telemetry = { emit: () => undefined } as any;
  return { svc: new OrgService(prisma, tenant, telemetry), org, audit, created };
}

describe('OrgService monthly spend limit (#888)', () => {
  it('an org with nothing set has the $100 default, not unlimited', async () => {
    const { svc } = makeService({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null }, 40);
    const cap = await svc.getSpendCap();
    expect(cap).toMatchObject({
      monthlySpendCapUsd: 100,
      limitSource: 'default',
      defaultMonthlySpendCapUsd: 100,
      customMonthlySpendCapUsd: null,
      monthToDateUsd: 40,
      remainingUsd: 60,
      exceeded: false,
      message: null,
    });
  });

  it('reports a reached limit with the product message', async () => {
    const { svc } = makeService({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null }, 100);
    const cap = await svc.getSpendCap();
    expect(cap.exceeded).toBe(true);
    expect(cap.message).toMatch(/^This organization reached its monthly spend limit/);
  });

  it('sets an explicit limit (e.g. $300), resets to the default, and turns it off only on request', async () => {
    const { svc, org, audit } = makeService({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null }, 150);
    await svc.updateSpendCap({ monthlySpendCapUsd: 300 });
    expect(org.monthlySpendCapUsd).toBe(300);
    expect(await svc.getSpendCap()).toMatchObject({ monthlySpendCapUsd: 300, limitSource: 'custom', exceeded: false });

    await svc.updateSpendCap({ unlimited: true });
    expect(org.monthlySpendCapDisabledAt).toBeInstanceOf(Date);
    expect(await svc.getSpendCap()).toMatchObject({
      monthlySpendCapUsd: null,
      limitSource: 'off',
      customMonthlySpendCapUsd: 300,
      monthToDateUsd: 150,
      exceeded: false,
    });

    await svc.updateSpendCap({ unlimited: false });
    expect(await svc.getSpendCap()).toMatchObject({ monthlySpendCapUsd: 300, limitSource: 'custom' });

    await svc.updateSpendCap({ monthlySpendCapUsd: null });
    expect(await svc.getSpendCap()).toMatchObject({ monthlySpendCapUsd: 100, limitSource: 'default', exceeded: true });

    expect(audit.map((a) => a.action)).toEqual([
      'org.spend_limit.updated',
      'org.spend_limit.disabled',
      'org.spend_limit.updated',
      'org.spend_limit.updated',
    ]);
  });

  it('setting a limit while it is off turns it back on', async () => {
    const { svc, org } = makeService({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: new Date() });
    await svc.updateSpendCap({ monthlySpendCapUsd: 50 });
    expect(org.monthlySpendCapDisabledAt).toBeNull();
  });

  it.each([
    [{}, /send monthlySpendCapUsd/],
    [{ monthlySpendCapUsd: -1 }, /non-negative/],
    [{ monthlySpendCapUsd: 'lots' as unknown as number }, /non-negative/],
    [{ monthlySpendCapUsd: 50, unlimited: true }, /not both/],
    [{ unlimited: 'yes' as unknown as boolean }, /true or false/],
  ])('rejects %j', async (body, msg) => {
    const { svc } = makeService({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null });
    await expect(svc.updateSpendCap(body)).rejects.toThrow(ValidationError);
    await expect(svc.updateSpendCap(body)).rejects.toThrow(msg);
  });

  it('a new org starts with the $100 limit stored, so Settings shows it from day one', async () => {
    const { svc, created } = makeService({ monthlySpendCapUsd: null, monthlySpendCapDisabledAt: null });
    (svc as any).prisma.withSystem = async (fn: (db: any) => Promise<unknown>) =>
      fn({
        organization: {
          findUnique: async () => null,
          create: async (args: any) => {
            created.push(args.data);
            return { id: ORG_ID, ...args.data };
          },
        },
        membership: { create: async () => ({}), count: async () => 0 },
        runnerProfile: { create: async () => ({}) },
      });
    await svc.create('u1', 'Acme', 'acme').catch(() => undefined);
    expect(created[0]).toMatchObject({ name: 'Acme', slug: 'acme', monthlySpendCapUsd: 100 });
  });
});
