jest.mock('@mergecrew/db', () => ({ withTenant: jest.fn(), withSystem: jest.fn(), getPrisma: jest.fn() }));
jest.mock('../src/modules/lifecycle/lifecycle-pr.service', () => ({ LifecyclePrService: class {} }));

import { parseMergecrewYaml } from '@mergecrew/config-yaml';
import { ValidationError } from '@mergecrew/domain';
import { LifecycleController } from '../src/modules/lifecycle/lifecycle.controller';
import { LifecycleService } from '../src/modules/lifecycle/lifecycle.service';
import type { LifecyclePrService } from '../src/modules/lifecycle/lifecycle-pr.service';
import { ORG_A, fakePrisma, fakeTenant } from './helpers';

/**
 * Saving a lifecycle stores exactly what was sent (after validation):
 * the built-in default workflows/agents are never merged in, so a
 * custom lifecycle reads back unchanged and repeated saves don't grow.
 */

const CUSTOM_YAML = `version: 1
lifecycle:
  workflows:
    - id: build
      description: Plan, code and review one change.
      agents: [planner, coder, reviewer, docs_checker]
      out: [ship]
    - id: ship
      agents: [shipper]
  human_gates:
    production_promote: notify
    sensitive_path_patterns: ["infra/**"]
agents:
  docs_checker:
    kind: Reviewer
    runWhen:
      changedPaths: ["docs/**", "*.md"]
  shipper:
    kind: Shipper
    skills: [repo.read_file]
budgetProfiles:
  default: {}
  research:
    run: { usd: 4 }
    agents:
      planner: { usd: 1.5 }
`;

function setup() {
  const rows: any[] = [];
  const project = { id: 'p-1', slug: 'web', organizationId: ORG_A };
  const tx = {
    project: {
      findFirst: jest.fn(async ({ where }: any) => (where.slug === project.slug ? project : null)),
    },
    lifecycle: {
      findFirst: jest.fn(async ({ where }: any) =>
        rows.filter((r) => r.projectId === where.projectId).sort((a, b) => b.version - a.version)[0] ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        rows.filter((r) => r.projectId === where.projectId).sort((a, b) => b.version - a.version),
      ),
      // Persist a JSON copy, like the jsonb column does.
      create: jest.fn(async ({ data }: any) => {
        const row = JSON.parse(JSON.stringify({ id: `lc-${rows.length + 1}`, name: null, ...data }));
        rows.push(row);
        return row;
      }),
    },
  };
  const svc = new LifecycleService(fakePrisma(tx), fakeTenant({ role: 'admin' }));
  const ctrl = new LifecycleController(svc, {} as LifecyclePrService);
  return { ctrl, rows };
}

const workflowIds = (lc: any) => lc.parsed.lifecycle.workflows.map((w: any) => w.id);

describe('lifecycle save (PUT /lifecycle)', () => {
  it('stores a custom lifecycle without merging in the default workflows', async () => {
    const { ctrl } = setup();
    const saved = await ctrl.upsert('web', { yaml: CUSTOM_YAML });
    const read = await ctrl.current('web');

    expect(read.version).toBe(saved.version);
    expect(read.sourceYaml).toBe(CUSTOM_YAML);
    expect(read.parsed).toEqual(JSON.parse(JSON.stringify(parseMergecrewYaml(CUSTOM_YAML).parsed)));
    expect(workflowIds(read)).toEqual(['build', 'ship']);
    expect(Object.keys(read.parsed.agents).sort()).toEqual(['docs_checker', 'shipper']);
    expect(read.parsed.agents.docs_checker.runWhen).toEqual({ changedPaths: ['docs/**', '*.md'] });
    expect(read.parsed.budgetProfiles.research).toEqual({ run: { usd: 4 }, agents: { planner: { usd: 1.5 } } });
    expect(read.parsed.lifecycle.human_gates).toEqual({
      production_promote: 'notify',
      sensitive_path_patterns: ['infra/**'],
    });
  });

  it('does not grow when the same lifecycle is saved twice', async () => {
    const { ctrl } = setup();
    const first = await ctrl.upsert('web', { yaml: CUSTOM_YAML });
    const second = await ctrl.upsert('web', { yaml: CUSTOM_YAML });
    expect(second.version).toBe(first.version + 1);
    expect(second.parsed).toEqual(first.parsed);
    expect(second.sourceYaml).toBe(first.sourceYaml);
    expect(workflowIds(await ctrl.current('web'))).toEqual(['build', 'ship']);
  });

  it('keeps a custom lifecycle intact through form edits (agent / workflow saves)', async () => {
    const { ctrl } = setup();
    await ctrl.upsert('web', { yaml: CUSTOM_YAML });
    const before = (await ctrl.current('web')).parsed;

    // Re-save an agent and a workflow unchanged, the way the editor's forms do.
    await ctrl.upsertAgent('web', 'docs_checker', before.agents.docs_checker);
    await ctrl.upsertWorkflow('web', 'ship', before.lifecycle.workflows[1]);
    const after = await ctrl.current('web');

    expect(after.parsed).toEqual(before);
    expect(workflowIds(after)).toEqual(['build', 'ship']);
    // The regenerated YAML parses back to the same config.
    expect(JSON.parse(JSON.stringify(parseMergecrewYaml(after.sourceYaml).parsed))).toEqual(before);
  });

  it('seeds the default lifecycle only when the project has none', async () => {
    const { ctrl, rows } = setup();
    const seeded = await ctrl.current('web');
    expect(seeded.version).toBe(1);
    expect(workflowIds(seeded)).toContain('discovery');

    await ctrl.upsert('web', { yaml: CUSTOM_YAML });
    const read = await ctrl.current('web');
    expect(read.version).toBe(2);
    expect(workflowIds(read)).toEqual(['build', 'ship']);
    expect(rows).toHaveLength(2);
  });

  it('saves a lifecycle whose bindings the runtime would drop, with warnings', async () => {
    const { ctrl, rows } = setup();
    // A coder binding tracker.create_issue and web.search is fine; a
    // reviewer binding a write skill still saves, with a warning.
    const yaml = CUSTOM_YAML.replace(
      'skills: [repo.read_file]\n',
      'skills: [repo.read_file]\n  coder:\n    kind: Coder\n    skills: [repo.read_file, repo.write_file, tracker.create_issue, web.search]\n',
    ).replace('    kind: Reviewer\n', '    kind: Reviewer\n    skills: [repo.read_file, repo.write_file]\n');
    const saved: any = await ctrl.upsert('web', { yaml });
    expect(rows).toHaveLength(1);
    expect(saved.warnings).toEqual([
      expect.objectContaining({ path: 'agents.docs_checker.skills.1' }),
    ]);
    const clean: any = await ctrl.upsert('web', { yaml: CUSTOM_YAML });
    expect(clean.warnings).toEqual([]);
  });

  it('rejects invalid YAML without writing a version', async () => {
    const { ctrl, rows } = setup();
    const bad = CUSTOM_YAML.replace('[shipper]', '[shippr]');
    await expect(ctrl.upsert('web', { yaml: bad })).rejects.toBeInstanceOf(ValidationError);
    await expect(ctrl.upsert('web', { yaml: '' })).rejects.toBeInstanceOf(ValidationError);
    expect(rows).toHaveLength(0);
  });
});
