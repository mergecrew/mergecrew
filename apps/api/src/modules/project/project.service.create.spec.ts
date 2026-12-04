// The tracker adapters and GitHub providers pull in ESM-only Octokit; create() never uses them.
jest.mock('@mergecrew/adapters-tracker', () => ({ GitHubIssuesProvider: class {} }));
jest.mock('../../common/github-providers.js', () => ({ githubProviderForOrg: jest.fn() }));

import { ConflictError, ValidationError } from '@mergecrew/domain';
import { ProjectService } from './project.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

function makeService(opts: { taken?: string[]; raceOn?: string } = {}) {
  const created: Array<{ slug: string; name: string }> = [];
  const tx = {
    project: {
      findFirst: async ({ where }: { where: { slug: string } }) =>
        opts.taken?.includes(where.slug) ? { id: 'existing' } : null,
      create: async ({ data }: { data: { slug: string; name: string } }) => {
        if (opts.raceOn === data.slug) throw Object.assign(new Error('unique'), { code: 'P2002' });
        created.push({ slug: data.slug, name: data.name });
        return { id: 'p1', ...data };
      },
    },
    orgLifecycleTemplate: { findFirst: async () => ({ parsed: {}, sourceYaml: '' }) },
    lifecycle: { create: async () => ({}) },
    schedule: { create: async () => ({}) },
    organization: { findUnique: async () => ({ timezone: 'UTC' }) },
  };
  const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  const telemetry = { emit: async () => undefined } as any;
  return { svc: new ProjectService(prisma, tenant, {} as any, telemetry, {} as any), created };
}

describe('ProjectService.create slugs (#869, #877)', () => {
  it('creates a project with a normalized slug', async () => {
    const { svc, created } = makeService();
    await svc.create({ name: ' Acme Billing ', slug: 'Acme Billing' });
    expect(created).toEqual([{ slug: 'acme-billing', name: 'Acme Billing' }]);
  });

  it('answers a taken slug with a 409 conflict', async () => {
    const { svc } = makeService({ taken: ['shop'] });
    const err = await svc.create({ name: 'Shop', slug: 'shop' }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.httpStatus).toBe(409);
    expect(err.message).toMatch(/already used/);
  });

  it('answers a create that lost the race for a slug with a 409', async () => {
    const { svc } = makeService({ raceOn: 'shop' });
    await expect(svc.create({ name: 'Shop', slug: 'shop' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('rejects the reserved slug "new" and the demo project slug', async () => {
    const { svc, created } = makeService();
    await expect(svc.create({ name: 'New', slug: 'new' })).rejects.toBeInstanceOf(ValidationError);
    const demo = await svc.create({ name: 'Demo SaaS', slug: 'demo-saas' }).catch((e) => e);
    expect(demo).toBeInstanceOf(ValidationError);
    expect(demo.message).toMatch(/demo project/);
    expect(created).toHaveLength(0);
  });

  it('rejects an empty name', async () => {
    const { svc } = makeService();
    await expect(svc.create({ name: ' ', slug: 'shop' })).rejects.toBeInstanceOf(ValidationError);
  });
});
