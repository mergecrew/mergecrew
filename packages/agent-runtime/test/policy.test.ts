import { describe, expect, it } from 'vitest';
import { PolicyEngine, minimatch, touchesDeploySensitivePaths } from '../src/policy.js';
import { READ_ONLY_KIND_NETWORK_PROBES } from '../src/loop.js';

const base = { agentDoNotTouch: [], projectSensitivePatterns: [], projectHardBlocked: ['**/.env*'] };

describe('commit gate evaluates the staged diff, not agent-supplied paths', () => {
  it('ignores declared paths when a staged-paths provider is wired', async () => {
    const policy = new PolicyEngine({ ...base, stagedPathsProvider: async () => ['src/a.ts', '.env.production'] });
    const d = await policy.checkCall('repo.git.commit', { message: 'x', paths: ['README.md'] });
    expect(d).toMatchObject({ ok: false, hard: true });
    expect(d.detail).toContain('.env.production');
  });

  it('a staged change outside declared paths that touches CI is gated', async () => {
    const policy = new PolicyEngine({ ...base, stagedPathsProvider: async () => ['.github/workflows/deploy.yml'] });
    const d = await policy.checkCall('repo.git.commit', { message: 'x', paths: [] });
    expect(d.ok).toBe(false);
    expect(d.reason).toBe('sensitive_path');
  });

  it('fails closed when the staged diff cannot be computed', async () => {
    const policy = new PolicyEngine({
      ...base,
      stagedPathsProvider: async () => {
        throw new Error('unsafe repo');
      },
    });
    expect(await policy.checkCall('repo.git.commit', { message: 'x' })).toMatchObject({ ok: false, hard: true });
  });

  it('clean staged diff passes', async () => {
    const policy = new PolicyEngine({ ...base, stagedPathsProvider: async () => ['src/a.ts'] });
    expect(await policy.checkCall('repo.git.commit', { message: 'x' })).toEqual({ ok: true });
  });
});

describe('default sensitive / hard-blocked paths', () => {
  const policy = new PolicyEngine({ ...base, projectHardBlocked: [] });
  it.each([
    '.github/workflows/ci.yml',
    './.github/workflows/ci.yml',
    '.github/actions/setup/action.yml',
    'Dockerfile',
    'apps/web/Dockerfile',
    'infra/docker/Dockerfile.runner',
    '.gitlab-ci.yml',
    '.circleci/config.yml',
    'Jenkinsfile',
    'infra/main.tf',
    'infra/prod.tfvars',
    'docker-compose.yml',
    '.devcontainer/devcontainer.json',
  ])('gates writes to %s', (p) => {
    const d = policy.check('repo.write_file', { path: p, content: '' });
    expect(d.ok, p).toBe(false);
  });

  it.each(['.git/config', '.git/hooks/pre-commit', '.gitmodules', 'lib/.gitattributes', '.env', 'apps/api/.env.local'])(
    'hard-blocks %s',
    (p) => {
      expect(policy.check('repo.write_file', { path: p, content: '' })).toMatchObject({ ok: false, hard: true });
    },
  );

  it('does not over-match ordinary files', () => {
    for (const p of ['src/DockerfileParser.ts', 'docs/terraform.md', 'src/oauth/callback.ts', 'README.md']) {
      expect(policy.check('repo.write_file', { path: p, content: '' }), p).toEqual({ ok: true });
    }
  });

  it('touchesDeploySensitivePaths reports workflow / Docker / IaC edits', () => {
    expect(touchesDeploySensitivePaths(['src/a.ts', '.github/workflows/deploy.yml', 'Dockerfile'])).toEqual([
      '.github/workflows/deploy.yml',
      'Dockerfile',
    ]);
    expect(touchesDeploySensitivePaths(['src/a.ts'])).toEqual([]);
  });

  it('`**/` matches whole segments only', () => {
    expect(minimatch('apps/auth/x.ts', '**/auth/**')).toBe(true);
    expect(minimatch('auth/x.ts', '**/auth/**')).toBe(true);
    expect(minimatch('apps/oauth/x.ts', '**/auth/**')).toBe(false);
  });
});

describe('irreversible skills', () => {
  it('deploy.prod is hard-rejected from the agent loop', async () => {
    const policy = new PolicyEngine(base);
    expect(await policy.checkCall('deploy.prod', { ref: 'main' })).toMatchObject({
      ok: false,
      hard: true,
      reason: 'production_promote',
    });
  });

  it('read-only probe exceptions do not include web.fetch_url', () => {
    expect(READ_ONLY_KIND_NETWORK_PROBES.has('web.fetch_url')).toBe(false);
  });
});

describe("agent do-not-touch refuses the call instead of gating the run", () => {
  const policy = new PolicyEngine({ ...base, agentDoNotTouch: ['docs/BACKLOG.md', '.github/**'] });

  it('refuses a write to a do-not-touch path, without asking for approval', async () => {
    const d = await policy.checkCall('repo.write_file', { path: 'docs/BACKLOG.md', content: 'x' });
    expect(d).toMatchObject({ ok: false, refuse: true });
    expect(d.hard).toBeFalsy();
  });

  it('wins over the built-in CI gate for paths the agent was told to leave alone', async () => {
    const d = await policy.checkCall('repo.write_file', { path: '.github/workflows/ci.yml', content: 'x' });
    expect(d).toMatchObject({ ok: false, refuse: true });
  });

  it('leaves other paths alone', async () => {
    expect(await policy.checkCall('repo.write_file', { path: 'src/a.ts', content: 'x' })).toEqual({ ok: true });
  });
});

describe('repo.edit_file goes through the same path policy as repo.write_file', () => {
  it('is refused on a do-not-touch path and hard-blocked on .env', async () => {
    const policy = new PolicyEngine({ ...base, agentDoNotTouch: ['docs/BACKLOG.md'] });
    expect(await policy.checkCall('repo.edit_file', { path: 'docs/BACKLOG.md', old_string: 'a', new_string: 'b' })).toMatchObject({ ok: false, refuse: true });
    expect(await policy.checkCall('repo.edit_file', { path: '.env', old_string: 'a', new_string: 'b' })).toMatchObject({ ok: false, hard: true });
  });
});

describe('agent writable paths (DocWriter writes docs only)', () => {
  const docs = ['docs/**', 'doc/**', '**/docs/**', '**/*.md', '**/*.mdx', '**/*.rst', '**/*.adoc'];
  const policy = new PolicyEngine({ ...base, agentWritablePaths: docs });

  it.each(['README.md', 'docs/guide/setup.md', 'packages/api/README.md', 'docs/conf.py', 'CHANGELOG.md'])(
    'allows %s',
    (path) => {
      expect(policy.check('repo.write_file', { path })).toEqual({ ok: true });
    },
  );

  it.each(['src/index.ts', 'package.json', 'apps/web/src/page.tsx', '.github/workflows/ci.yml'])(
    'refuses %s and lets the agent carry on',
    (path) => {
      expect(policy.check('repo.edit_file', { path })).toMatchObject({ ok: false, refuse: true });
    },
  );

  it('applies to the staged diff at commit time', async () => {
    const p = new PolicyEngine({
      ...base,
      agentWritablePaths: docs,
      stagedPathsProvider: async () => ['docs/a.md', 'src/b.ts'],
    });
    const d = await p.checkCall('repo.git.commit', { message: 'docs' });
    expect(d).toMatchObject({ ok: false, refuse: true });
    expect(d.detail).toContain('src/b.ts');
  });

  it('is off when unset', () => {
    expect(new PolicyEngine(base).check('repo.write_file', { path: 'src/index.ts' })).toEqual({ ok: true });
  });
});
