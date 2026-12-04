/**
 * Slack digest buttons follow the HTTP rules: the acting role is the
 * user's membership in the changeset's own org, rollback needs admin,
 * promote and defer need operator, and demo projects stay read-only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const CS_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CS_DEMO = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const changesets = [
  {
    id: CS_B,
    organizationId: ORG_B,
    projectId: 'p-b',
    dailyRunId: 'r-b',
    project: { demo: false },
  },
  {
    id: CS_DEMO,
    organizationId: ORG_B,
    projectId: 'p-demo',
    dailyRunId: 'r-d',
    project: { demo: true },
  },
];
let memberships: Array<{ userId: string; organizationId: string; role: string }> = [];
const updates: Array<{ id: string; status: string }> = [];

const tx = {
  user: { findFirst: async () => ({ id: USER }) },
  membership: {
    findFirst: async ({ where }: any) =>
      memberships.find(
        (m) =>
          m.userId === where.userId &&
          (!where.organizationId || m.organizationId === where.organizationId),
      ) ?? null,
  },
  changeset: {
    findFirst: async ({ where }: any) =>
      changesets.find(
        (c) =>
          c.id === where.id && (!where.organizationId || c.organizationId === where.organizationId),
      ) ?? null,
    update: async ({ where, data }: any) => {
      updates.push({ id: where.id, status: data.status });
      return {};
    },
  },
  decision: { create: async () => ({ id: 'dec-1' }) },
};

vi.mock('@mergecrew/db', () => ({
  withSystem: async (fn: (t: unknown) => unknown) => fn(tx),
  withTenant: async (_org: string, fn: (t: unknown) => unknown) => fn(tx),
}));

const { applyDigestDecision } = await import('../src/slack-interactivity.js');

const deps = () => ({
  logger: { info: vi.fn(), warn: vi.fn() } as any,
  eventlog: { emit: vi.fn(async () => ({})) } as any,
  dispatchQueue: { add: vi.fn(async () => ({})) } as any,
});

const decide = (changesetId: string, action: 'promote' | 'rollback' | 'defer', d = deps()) =>
  applyDigestDecision({ userId: USER, changesetId, action, deps: d });

describe('Slack digest actions', () => {
  beforeEach(() => {
    updates.length = 0;
    delete process.env.MERGECREW_DEMO_MODE;
  });

  it("uses the role in the changeset's org, not another org the user is in", async () => {
    // Owner of org A, viewer of org B: no rollback in org B.
    memberships = [
      { userId: USER, organizationId: ORG_A, role: 'owner' },
      { userId: USER, organizationId: ORG_B, role: 'viewer' },
    ];
    await expect(decide(CS_B, 'rollback')).rejects.toThrow(/requires the admin role/);
    await expect(decide(CS_B, 'defer')).rejects.toThrow(/requires the operator role/);
    expect(updates).toEqual([]);
  });

  it('needs admin for rollback and operator for promote and defer', async () => {
    memberships = [{ userId: USER, organizationId: ORG_B, role: 'operator' }];
    await expect(decide(CS_B, 'rollback')).rejects.toThrow(/admin/);
    await decide(CS_B, 'defer');
    await decide(CS_B, 'promote');
    expect(updates.map((u) => u.status)).toEqual(['deferred', 'promoted']);

    memberships = [{ userId: USER, organizationId: ORG_B, role: 'admin' }];
    const d = deps();
    await decide(CS_B, 'rollback', d);
    expect(updates.at(-1)?.status).toBe('rolled_back');
    expect(d.dispatchQueue.add).toHaveBeenCalledWith(
      'rollback',
      expect.objectContaining({ organizationId: ORG_B }),
      expect.anything(),
    );
  });

  it('refuses users who are not in the changeset org', async () => {
    memberships = [{ userId: USER, organizationId: ORG_A, role: 'owner' }];
    await expect(decide(CS_B, 'promote')).rejects.toThrow(/not found/);
    expect(updates).toEqual([]);
  });

  it('keeps demo projects read-only unless demo mode is on', async () => {
    memberships = [{ userId: USER, organizationId: ORG_B, role: 'owner' }];
    await expect(decide(CS_DEMO, 'promote')).rejects.toThrow(/read-only demo/);
    process.env.MERGECREW_DEMO_MODE = '1';
    await decide(CS_DEMO, 'promote');
    expect(updates).toEqual([{ id: CS_DEMO, status: 'promoted' }]);
  });

  it('rejects malformed changeset ids', async () => {
    memberships = [{ userId: USER, organizationId: ORG_B, role: 'owner' }];
    await expect(decide('not-a-uuid', 'promote')).rejects.toThrow(/not found/);
  });
});
