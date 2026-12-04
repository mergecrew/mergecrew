import { ConflictError, ValidationError } from '@mergecrew/domain';
import { OrgService } from './org.service';

function makeService(opts: { taken?: string[]; raceOn?: string } = {}) {
  const created: Array<{ name: string; slug: string }> = [];
  const tx = {
    organization: {
      findUnique: async ({ where }: { where: { slug: string } }) =>
        opts.taken?.includes(where.slug) ? { id: 'existing' } : null,
      create: async ({ data }: { data: { name: string; slug: string } }) => {
        if (opts.raceOn === data.slug) throw Object.assign(new Error('unique'), { code: 'P2002' });
        created.push(data);
        return { id: 'org-1', ...data };
      },
    },
    membership: { create: async () => ({}), count: async () => 0 },
    runnerProfile: { create: async () => ({}) },
  };
  const prisma = { withSystem: async (fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
  const telemetry = { emit: async () => undefined } as any;
  return { svc: new OrgService(prisma, {} as any, telemetry), created };
}

describe('OrgService.create slugs (#869, #877)', () => {
  it('creates an org with a normalized slug and trimmed name', async () => {
    const { svc, created } = makeService();
    const org = await svc.create('u1', '  Acme Billing ', 'Acme-Billing-');
    expect(org.slug).toBe('acme-billing');
    expect(created).toEqual([expect.objectContaining({ name: 'Acme Billing', slug: 'acme-billing' })]);
  });

  it('answers a taken slug with a 409 conflict, not a 404', async () => {
    const { svc } = makeService({ taken: ['acme'] });
    const err = await svc.create('u1', 'Acme', 'acme').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.httpStatus).toBe(409);
    expect(err.message).toMatch(/already taken/);
  });

  it('answers a create that lost the race for a slug with a 409', async () => {
    const { svc } = makeService({ raceOn: 'acme' });
    await expect(svc.create('u1', 'Acme', 'acme')).rejects.toBeInstanceOf(ConflictError);
  });

  it.each(['new', 'api', 'login'])('rejects the reserved slug %s', async (slug) => {
    const { svc, created } = makeService();
    const err = await svc.create('u1', 'Acme', slug).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toMatch(/reserved/);
    expect(created).toHaveLength(0);
  });

  it('rejects an empty name or a slug with no letters or numbers', async () => {
    const { svc } = makeService();
    await expect(svc.create('u1', '  ', 'acme')).rejects.toBeInstanceOf(ValidationError);
    await expect(svc.create('u1', 'Acme', '---')).rejects.toBeInstanceOf(ValidationError);
  });
});
