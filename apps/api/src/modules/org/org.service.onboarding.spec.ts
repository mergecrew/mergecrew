import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ONBOARDING_STEPS, type RunBlocker, type RunReadiness } from '@mergecrew/domain';
import { OrgService } from './org.service';

let readiness: RunReadiness | null = null;
jest.mock('../../common/run-readiness.js', () => ({
  orgRunReadiness: jest.fn(async () => readiness),
}));

function readinessWith(
  blockers: Array<Pick<RunBlocker, 'code' | 'area' | 'message'>>,
): RunReadiness {
  return {
    runnable: blockers.length === 0,
    status: blockers.length === 0 ? 'active' : 'setup_incomplete',
    paused: false,
    pausedScope: null,
    pausedReason: null,
    blockers: blockers.map((b) => ({ ...b, scope: 'org' })) as RunBlocker[],
  };
}

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';
const WEB_APP_DIR = join(__dirname, '../../../../web/src/app');

// Resolves a web path to a Next.js app-router page, following route groups
// `(group)` and dynamic segments `[param]` the same way the router does.
function routeExists(dir: string, segments: string[]): boolean {
  const entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const group of entries.filter((e) => /^\(.+\)$/.test(e.name))) {
    if (routeExists(join(dir, group.name), segments)) return true;
  }
  if (segments.length === 0) return existsSync(join(dir, 'page.tsx'));
  const [head, ...rest] = segments;
  const candidates = entries.filter((e) => e.name === head || /^\[[^.\]]+\]$/.test(e.name));
  return candidates.some((e) => routeExists(join(dir, e.name), rest));
}

function makeService(project: { slug: string } | null, opts: { providers?: number } = {}) {
  const tx = {
    llmProvider: { count: async () => opts.providers ?? 0 },
    runnerProfile: { findUnique: async () => null },
    project: {
      findMany: async () =>
        project
          ? [
              {
                id: 'p1',
                slug: project.slug,
                name: 'Shop',
                connectedRepo: null,
                deployTargets: [],
                promotionStrategy: null,
              },
            ]
          : [],
    },
  };
  const prisma = { withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx) } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  return new OrgService(prisma, tenant, {} as any);
}

describe('OrgService.onboarding actionUrls (#867)', () => {
  it.each([
    ['a fresh org', null],
    ['an org with a project', { slug: 'shop' }],
  ])('every step links to an existing web route for %s', async (_label, project) => {
    const { steps } = await makeService(project).onboarding('acme');
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      const path = step.actionUrl.split(/[?#]/)[0];
      expect({ key: step.key, path, exists: routeExists(WEB_APP_DIR, path.split('/').filter(Boolean)) }).toEqual({
        key: step.key,
        path,
        exists: true,
      });
    }
  });

  // The wizard hands off to separate pages (runner profile, settings,
  // new project). Each link must carry a same-org `returnTo` pointing back
  // at the wizard so the destination page can send the operator back.
  it.each([
    ['a fresh org', null],
    ['an org with a project', { slug: 'shop' }],
  ])('every step carries returnTo=/orgs/<slug>/onboarding for %s', async (_label, project) => {
    const { steps } = await makeService(project).onboarding('acme');
    for (const step of steps) {
      const url = new URL(step.actionUrl, 'http://web.test');
      expect({ key: step.key, returnTo: url.searchParams.get('returnTo') }).toEqual({
        key: step.key,
        returnTo: '/orgs/acme/onboarding',
      });
    }
  });

  it('keeps the #llm fragment after the query string', async () => {
    const { steps } = await makeService(null).onboarding('acme');
    const llm = steps.find((s) => s.key === 'llm_provider')!;
    expect(llm.actionUrl).toBe('/orgs/acme/settings?returnTo=%2Forgs%2Facme%2Fonboarding#llm');
  });
});

describe('OrgService.onboarding completes steps only when they work (#871, #872)', () => {
  afterEach(() => {
    readiness = null;
  });

  const step = async (svc: OrgService, key: string) =>
    (await svc.onboarding('acme')).steps.find((s) => s.key === key)!;

  it('keeps the LLM step pending while no provider can serve a run', async () => {
    readiness = readinessWith([
      { code: 'llm_no_routable_model', area: 'llm', message: 'no LLM profile points at a model' },
    ]);
    const llm = await step(makeService(null, { providers: 1 }), 'llm_provider');
    expect(llm.status).toBe('pending');
    expect(llm.blocker).toEqual({
      code: 'llm_no_routable_model',
      message: 'no LLM profile points at a model',
    });
  });

  it('completes the LLM step with a provider and no LLM blocker', async () => {
    readiness = readinessWith([]);
    expect((await step(makeService(null, { providers: 1 }), 'llm_provider')).status).toBe(
      'complete',
    );
    // No provider at all: pending, nothing to explain beyond the step itself.
    const none = await step(makeService(null, { providers: 0 }), 'llm_provider');
    expect(none.status).toBe('pending');
    expect(none.blocker).toBeNull();
  });

  it.each([
    ['runner_profile_missing', 'no runner is connected'],
    ['runner_not_trusted', 'the built-in runner isn’t available'],
    ['runner_not_checked_in', 'no runner has checked in yet'],
    ['runner_offline', 'runner offline since Dec 15, 08:03 UTC'],
  ])('keeps the runner step pending on %s, with the reason', async (code, message) => {
    readiness = readinessWith([{ code: code as RunBlocker['code'], area: 'runner', message }]);
    const runner = await step(makeService(null), 'runner_profile');
    expect(runner.status).toBe('pending');
    expect(runner.blocker).toEqual({ code, message });
  });

  it('completes the runner step once runs could use the runner', async () => {
    readiness = readinessWith([
      { code: 'llm_provider_missing', area: 'llm', message: 'add an LLM provider' },
    ]);
    expect((await step(makeService(null), 'runner_profile')).status).toBe('complete');
  });

  it('keeps the runner step pending when readiness is unavailable', async () => {
    readiness = null;
    expect((await step(makeService(null), 'runner_profile')).status).toBe('pending');
  });

  it('returns the project the project steps evaluate', async () => {
    readiness = readinessWith([]);
    expect((await makeService({ slug: 'shop' }).onboarding('acme')).project).toEqual({
      slug: 'shop',
      name: 'Shop',
    });
    expect((await makeService(null).onboarding('acme')).project).toBeNull();
  });
});

describe('OrgService.onboarding step list (#875)', () => {
  it('returns the shared step list, in order, with its labels', async () => {
    const { steps } = await makeService(null).onboarding('acme');
    expect(steps.map((s) => [s.key, s.label])).toEqual(
      ONBOARDING_STEPS.map((s) => [s.key, s.label]),
    );
  });
});
