/**
 * `autoMergePullRequests`: the project setting that lets mergecrew merge
 * its own pull requests. The PATCH accepts a boolean only and returns it.
 */
jest.mock('@mergecrew/adapters-vcs', () => ({}));
jest.mock('@mergecrew/adapters-tracker', () => ({ GitHubIssuesProvider: class {} }));

import { ValidationError } from '@mergecrew/domain';
import { ProjectService } from './project.service';

const ORG = '00000000-0000-0000-0000-00000000000a';

function makeService() {
  const updates: any[] = [];
  const project = {
    id: 'p1',
    organizationId: ORG,
    slug: 'shop',
    graphProfile: 'roster',
    graphYaml: null,
    autoMergePullRequests: false,
  };
  const tx = {
    project: {
      findFirst: async () => project,
      update: async ({ data }: any) => (updates.push(data), { ...project, ...data }),
    },
  };
  const prisma = {
    withTenant: async (_o: string, fn: (t: any) => Promise<unknown>) => fn(tx),
  } as any;
  const tenant = {
    require: () => ({
      organizationId: ORG,
      organizationSlug: 'acme',
      userId: 'u',
      role: 'operator',
    }),
  } as any;
  const svc = new ProjectService(
    prisma,
    tenant,
    {} as any,
    { emit: async () => {} } as any,
    { emit: async () => {} } as any,
  );
  return { svc, updates };
}

describe('project autoMergePullRequests setting', () => {
  it('turns on and off and returns the stored value', async () => {
    const { svc, updates } = makeService();
    expect((await svc.update('shop', { autoMergePullRequests: true })).autoMergePullRequests).toBe(
      true,
    );
    expect((await svc.update('shop', { autoMergePullRequests: false })).autoMergePullRequests).toBe(
      false,
    );
    expect(updates).toEqual([{ autoMergePullRequests: true }, { autoMergePullRequests: false }]);
  });

  it('rejects anything but a boolean', async () => {
    const { svc, updates } = makeService();
    for (const v of ['true', 1, null]) {
      await expect(svc.update('shop', { autoMergePullRequests: v as any })).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(updates).toEqual([]);
  });

  it('leaves the setting alone when the patch omits it', async () => {
    const { svc, updates } = makeService();
    await svc.update('shop', { autoMergeThreshold: 30 });
    expect(updates).toEqual([{ autoMergeThreshold: 30 }]);
  });
});
