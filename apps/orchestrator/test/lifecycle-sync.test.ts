/**
 * A lifecycle synced from the repo's `mergecrew.yaml` is stored exactly
 * as written, the same as one saved from the Lifecycle page: the default
 * workflows and agents are not merged in. Built-in agents the file names
 * without defining fall back to their default definition in the runner.
 */

import { afterAll, describe, expect, it } from 'vitest';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import {
  lifecycleFromRepoYaml,
  repoYamlProblem,
  syncLifecycleFromRepo,
} from '../src/lifecycle-sync.js';
import { agentDefinitionFor } from '../src/orchestrator.js';
import { integrationEnv } from './integration-env.js';

const env = integrationEnv({ db: true });

const CUSTOM_YAML = `version: 1
lifecycle:
  workflows:
    - id: plan
      agents: [planner]
      out: [build]
    - id: build
      agents: [coder]
      out: []
agents:
  coder:
    kind: Coder
    skills: [repo.read_file]
`;

describe('lifecycleFromRepoYaml', () => {
  it('keeps the workflows and agents as written (no default discovery / pm)', () => {
    const cfg = lifecycleFromRepoYaml(CUSTOM_YAML);
    expect(cfg.lifecycle.workflows.map((w) => w.id)).toEqual(['plan', 'build']);
    expect(Object.keys(cfg.agents ?? {})).toEqual(['coder']);
  });

  it('dispatch resolves built-in agents the file names without defining', () => {
    const cfg = lifecycleFromRepoYaml(CUSTOM_YAML);
    expect(agentDefinitionFor(cfg, 'coder')?.skills).toEqual(['repo.read_file']);
    expect(agentDefinitionFor(cfg, 'planner')?.kind).toBe('Planner');
    expect(agentDefinitionFor(cfg, 'pm')?.kind).toBe('PM');
    expect(agentDefinitionFor(cfg, 'not_an_agent')).toBeUndefined();
  });

  it('throws on a file that fails the schema', () => {
    expect(() => lifecycleFromRepoYaml('lifecycle: 3')).toThrow();
  });
});

describe('repoYamlProblem', () => {
  it('explains a file with only runner / build blocks', () => {
    const msg = repoYamlProblem(
      'runner:\n  image: ghcr.io/mergecrew/runner-node:26\nbuild:\n  commands:\n    test: { cmd: npm, args: [test] }\n',
    );
    expect(msg).toMatch(
      /^mergecrew.yaml in the repo was not applied: it has no `version: 1` and `lifecycle:` sections\./,
    );
    expect(msg).toContain('replaces the whole lifecycle');
    expect(msg).toContain('Lifecycle page');
    expect(msg).toMatch(/This run uses the lifecycle saved in Mergecrew\.$/);
  });

  it('names the first problem and its line otherwise', () => {
    const msg = repoYamlProblem(`${CUSTOM_YAML}runner:\n  resources:\n    memory: lots\n`);
    expect(msg).toMatch(
      /^mergecrew.yaml in the repo was not applied: runner.resources.memory: .+ \(line \d+\)\./,
    );
  });

  it('reports YAML syntax errors', () => {
    expect(repoYamlProblem('version: 1\nlifecycle: [\n')).toMatch(
      /was not applied: .+\. This run uses/,
    );
  });
});

const prisma = buildClientForUrl(process.env.DATABASE_URL ?? '');
const PREFIX = `lc-sync-${Date.now()}`;
const orgs: string[] = [];

afterAll(async () => {
  if (!env.ready) return;
  for (const id of orgs) {
    await prisma.lifecycle.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.connectedRepo.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.organization.delete({ where: { id } }).catch(() => {});
  }
  await prisma.$disconnect();
});

async function seed(slug: string) {
  const org = await prisma.organization.create({ data: { slug: `${PREFIX}-${slug}`, name: slug } });
  orgs.push(org.id);
  const project = await prisma.project.create({ data: { organizationId: org.id, slug: 'p', name: 'P' } });
  await prisma.connectedRepo.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      vcsProvider: 'github',
      installationId: '1',
      repoId: '1',
      repoFullName: 'example/repo',
      defaultBranch: 'main',
    },
  });
  await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: 'old',
      parsed: { lifecycle: { workflows: [] }, agents: {} } as any,
    },
  });
  return { organizationId: org.id, projectId: project.id };
}

env.describe('syncLifecycleFromRepo', () => {
  it('stores the repo file as written', async () => {
    const s = await seed('as-written');
    const out = await syncLifecycleFromRepo({
      ...s,
      logger: pino({ level: 'silent' }),
      readRepoFile: async () => CUSTOM_YAML,
    });
    expect(out).toEqual({ synced: true, version: 2 });
    const lc = await prisma.lifecycle.findFirst({ where: { projectId: s.projectId }, orderBy: { version: 'desc' } });
    const parsed = lc?.parsed as { lifecycle: { workflows: Array<{ id: string }> }; agents: Record<string, unknown> };
    expect(lc?.sourceYaml).toBe(CUSTOM_YAML);
    expect(parsed.lifecycle.workflows.map((w) => w.id)).toEqual(['plan', 'build']);
    expect(Object.keys(parsed.agents)).toEqual(['coder']);
  });

  it('skips an unchanged file and keeps the last version on a parse failure', async () => {
    const s = await seed('unchanged');
    const logger = pino({ level: 'silent' });
    await syncLifecycleFromRepo({ ...s, logger, readRepoFile: async () => CUSTOM_YAML });
    expect(await syncLifecycleFromRepo({ ...s, logger, readRepoFile: async () => CUSTOM_YAML })).toEqual({
      synced: false,
      reason: 'unchanged',
    });
    expect(await syncLifecycleFromRepo({ ...s, logger, readRepoFile: async () => 'lifecycle: 3' })).toEqual({
      synced: false,
      reason: 'parse-failed',
      message: repoYamlProblem('lifecycle: 3'),
    });
    expect(
      await syncLifecycleFromRepo({
        ...s,
        logger,
        readRepoFile: async () => {
          throw new Error('404');
        },
      }),
    ).toEqual({ synced: false, reason: 'no-yaml-in-repo' });
  });
});
