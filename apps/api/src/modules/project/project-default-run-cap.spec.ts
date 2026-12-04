/**
 * New projects start with a $10 cap per run: the default lifecycle
 * template's `budgetProfiles.default.run.usd`. Only lifecycles created
 * from the template get it; stored lifecycles are never rewritten.
 */
jest.mock('@mergecrew/adapters-vcs', () => ({}));
jest.mock('@mergecrew/adapters-tracker', () => ({ GitHubIssuesProvider: class {} }));

import { MergecrewConfig } from '@mergecrew/domain';
import { parseMergecrewYaml, DEFAULT_MERGECREW_YAML } from '@mergecrew/config-yaml';
import { ProjectService } from './project.service';

const ORG = '00000000-0000-0000-0000-00000000000a';

function makeService(orgTemplate: { parsed: unknown; sourceYaml: string } | null) {
  const lifecycles: Array<{ version: number; parsed: any; sourceYaml: string; name: string }> = [];
  const tx = {
    project: {
      // No project has the slug yet (create checks for a taken slug first).
      findFirst: async () => null,
      create: async ({ data }: any) => ({ id: 'p1', ...data }),
    },
    organization: { findUnique: async () => ({ timezone: 'UTC' }) },
    orgLifecycleTemplate: { findFirst: async () => orgTemplate },
    lifecycle: { create: async ({ data }: any) => (lifecycles.push(data), data) },
    schedule: { create: async ({ data }: any) => data },
  };
  const prisma = { withTenant: async (_o: string, fn: (t: any) => Promise<unknown>) => fn(tx) } as any;
  const tenant = { require: () => ({ organizationId: ORG, organizationSlug: 'acme', userId: 'u', role: 'admin' }) } as any;
  const telemetry = { emit: async () => {} } as any;
  const eventlog = { append: async () => {}, emit: async () => {} } as any;
  return { svc: new ProjectService(prisma, tenant, {} as any, telemetry, eventlog), lifecycles };
}

describe('new project default run cap', () => {
  it("gives a new project's lifecycle a $10 per-run cap", async () => {
    const { svc, lifecycles } = makeService(null);
    await svc.create({ name: 'Shop', slug: 'shop' });

    // v1 bootstrap and the auto-applied default template (v2) both carry it.
    expect(lifecycles.map((l) => l.version)).toEqual([1, 2]);
    for (const lc of lifecycles) {
      const cfg = MergecrewConfig.parse(lc.parsed);
      expect(cfg.budgetProfiles?.default?.run?.usd).toBe(10);
    }
    // The YAML the lifecycle editor shows says the same.
    expect(parseMergecrewYaml(lifecycles[1]!.sourceYaml).parsed.budgetProfiles?.default?.run?.usd).toBe(10);
  });

  it("keeps an org's own default template as it is", async () => {
    const own = { version: 1, lifecycle: { workflows: [] }, agents: {}, skills: {} };
    const { svc, lifecycles } = makeService({ parsed: own, sourceYaml: 'version: 1\n' });
    await svc.create({ name: 'Shop', slug: 'shop' });
    expect(lifecycles).toHaveLength(1);
    expect(lifecycles[0]!.parsed).toEqual(own);
  });

  it('is in the default template source', () => {
    expect(parseMergecrewYaml(DEFAULT_MERGECREW_YAML).parsed.budgetProfiles).toEqual({
      default: { run: { usd: 10 }, agents: {} },
    });
  });
});
