/**
 * Blast-radius limits decide what agents may push: every change to them
 * (settings form, or "Raise the limit" on a blocked changeset, both via
 * PATCH project) writes one audit entry with the old and new values.
 */
jest.mock('@mergecrew/adapters-vcs', () => ({}));
jest.mock('@mergecrew/adapters-tracker', () => ({ GitHubIssuesProvider: class {} }));

import { ProjectService } from './project.service';

const ORG = '00000000-0000-0000-0000-00000000000a';

function makeService() {
  const audits: any[] = [];
  const project = {
    id: 'p1',
    organizationId: ORG,
    slug: 'shop',
    graphProfile: 'roster',
    graphYaml: null,
    maxFilesChanged: 25,
    maxLinesChanged: 1000,
    deniedPaths: ['**/.env'],
  };
  const tx = {
    project: {
      findFirst: async () => project,
      update: async ({ data }: any) => ({ ...project, ...data }),
    },
    auditLogEntry: { create: async ({ data }: any) => (audits.push(data), data) },
  };
  const prisma = {
    withTenant: async (_o: string, fn: (t: any) => Promise<unknown>) => fn(tx),
  } as any;
  const tenant = {
    require: () => ({
      organizationId: ORG,
      organizationSlug: 'acme',
      userId: 'u-admin',
      role: 'admin',
    }),
  } as any;
  const svc = new ProjectService(
    prisma,
    tenant,
    {} as any,
    { emit: async () => {} } as any,
    {
      emit: async () => {},
    } as any,
  );
  return { svc, audits };
}

describe('project guardrail audit', () => {
  it('records old and new limits when they change', async () => {
    const { svc, audits } = makeService();
    await svc.update('shop', { maxLinesChanged: 1500, maxFilesChanged: 25 });
    expect(audits).toEqual([
      expect.objectContaining({
        actorUserId: 'u-admin',
        action: 'project.guardrails.updated',
        target: { projectId: 'p1', projectSlug: 'shop' },
        metadata: { maxLinesChanged: { from: 1000, to: 1500 } },
      }),
    ]);
  });

  it('records deny-list edits', async () => {
    const { svc, audits } = makeService();
    await svc.update('shop', { deniedPaths: ['**/.env', '.github/**'] });
    expect(audits[0].metadata).toEqual({
      deniedPaths: { from: ['**/.env'], to: ['**/.env', '.github/**'] },
    });
  });

  it('writes nothing when no guardrail changed', async () => {
    const { svc, audits } = makeService();
    await svc.update('shop', { autoMergeThreshold: 30 });
    await svc.update('shop', { maxFilesChanged: 25, deniedPaths: ['**/.env'] });
    expect(audits).toEqual([]);
  });
});
