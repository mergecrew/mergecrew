import { describe, expect, it } from 'vitest';
import {
  PolicyEngine,
  minimatch,
  normalizeRel,
  touchesDeploySensitivePaths,
} from '../src/policy.js';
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

describe('repo.delete_file and repo.move_file go through the same path policy as repo.write_file', () => {
  const policy = new PolicyEngine({ ...base, agentDoNotTouch: ['docs/BACKLOG.md'] });

  it('allows ordinary paths', async () => {
    expect(await policy.checkCall('repo.delete_file', { path: 'src/tmpprobe.test.ts' })).toEqual({
      ok: true,
    });
    expect(await policy.checkCall('repo.move_file', { from: 'src/a.ts', to: 'src/b.ts' })).toEqual({
      ok: true,
    });
  });

  it('checks every path of a multi-file delete', async () => {
    expect(
      await policy.checkCall('repo.delete_file', { paths: ['src/a.ts', 'docs/BACKLOG.md'] }),
    ).toMatchObject({
      ok: false,
      refuse: true,
    });
    expect(
      await policy.checkCall('repo.delete_file', { path: 'src/a.ts', paths: ['.env'] }),
    ).toMatchObject({
      ok: false,
      hard: true,
    });
  });

  it('checks both ends of a move', async () => {
    expect(await policy.checkCall('repo.move_file', { from: '.env', to: 'env.txt' })).toMatchObject(
      { ok: false, hard: true },
    );
    expect(
      await policy.checkCall('repo.move_file', { from: 'notes.md', to: 'docs/BACKLOG.md' }),
    ).toMatchObject({
      ok: false,
      refuse: true,
    });
    expect(
      await policy.checkCall('repo.move_file', { from: 'src/a.ts', to: 'src/../../a.ts' }),
    ).toMatchObject({
      ok: false,
      hard: true,
    });
  });

  it('gates CI paths like a write', () => {
    expect(policy.check('repo.delete_file', { path: '.github/workflows/ci.yml' }).ok).toBe(false);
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

describe('built-in path rules at tool time (#887)', () => {
  // How the runner builds it for the default lifecycle: no project hard
  // blocks, no project sensitive globs, the coder has no do-not-touch.
  const policy = new PolicyEngine({ agentDoNotTouch: [], projectSensitivePatterns: [], projectHardBlocked: [] });
  const write = (path: string) => policy.check('repo.write_file', { path, content: '' });

  it.each([
    'src/index.ts',
    'apps/web/src/app/page.tsx',
    'package.json',
    'pnpm-lock.yaml',
    'README.md',
    'test/api.test.ts',
    '.env.example',
    'apps/api/.env.example',
    'src/migration-helper.ts',
    'src/secrets/vault.ts',
    'src/credentials.ts',
  ])('lets the coder edit %s', (p) => {
    expect(write(p), p).toEqual({ ok: true });
  });

  it.each([
    '.env',
    'apps/api/.env.production',
    'id_rsa',
    'certs/server.pem',
    'config/master.key',
    'secrets/prod.yaml',
    'config/credentials.json',
    'k8s/db-secret.yaml',
    '.npmrc',
    'terraform/terraform.tfstate',
  ])('hard-blocks %s', (p) => {
    expect(write(p), p).toMatchObject({ ok: false, hard: true });
  });

  it.each([
    ['db/migrations/0001_init.sql', 'migration'],
    ['alembic/versions/abc.py', 'migration'],
    ['db/migrate/20240101_add_users.rb', 'migration'],
    ['.github/workflows/ci.yml', 'sensitive_path'],
    ['terraform/main.tf', 'sensitive_path'],
    ['src/auth/session.ts', 'auth_path'],
  ])('asks a human before writing %s', (p, reason) => {
    const d = write(p);
    expect(d, p).toMatchObject({ ok: false, reason });
    expect(d.hard, p).toBeFalsy();
    expect(d.refuse, p).toBeFalsy();
  });

  it('hard-blocks a staged secret at commit time', async () => {
    const p = new PolicyEngine({
      agentDoNotTouch: [],
      projectSensitivePatterns: [],
      projectHardBlocked: [],
      stagedPathsProvider: async () => ['src/a.ts', 'deploy/id_rsa'],
    });
    expect(await p.checkCall('repo.git.commit', { message: 'x' })).toMatchObject({ ok: false, hard: true });
    expect(p.hardBlockedPaths(['src/a.ts', 'deploy/id_rsa', '.env.example'])).toEqual(['deploy/id_rsa']);
  });

  it('auto-deploy check ignores migrations and source', () => {
    expect(touchesDeploySensitivePaths(['db/migrations/1.sql', 'src/a.ts', 'compose.yaml'])).toEqual(['compose.yaml']);
  });
});

describe('paths are judged where the write lands (`..` resolved)', () => {
  it('normalizeRel resolves `.` and `..` segments and keeps escapes visible', () => {
    expect(normalizeRel('docs/../src/x.ts')).toBe('src/x.ts');
    expect(normalizeRel('./a//b/./c')).toBe('a/b/c');
    expect(normalizeRel('a\\b\\..\\c')).toBe('a/c');
    expect(normalizeRel('src/../.github/workflows/x.yml')).toBe('.github/workflows/x.yml');
    expect(normalizeRel('a/../../x')).toBe('../x');
    expect(normalizeRel('../../etc/passwd')).toBe('../../etc/passwd');
    expect(normalizeRel('a/..')).toBe('');
  });

  it('a docs-only agent cannot write src/ through docs/..', () => {
    const policy = new PolicyEngine({ ...base, agentWritablePaths: ['docs/**'] });
    expect(policy.check('repo.write_file', { path: 'docs/guide.md' })).toEqual({ ok: true });
    const d = policy.check('repo.write_file', { path: 'docs/../src/x.ts' });
    expect(d).toMatchObject({ ok: false, refuse: true });
    expect(d.detail).toContain('src/x.ts');
  });

  it('hard blocks and review rules apply after resolving `..`', () => {
    const policy = new PolicyEngine(base);
    expect(policy.check('repo.write_file', { path: 'src/../.env' })).toMatchObject({
      ok: false,
      hard: true,
    });
    expect(
      policy.check('repo.edit_file', { path: 'src/../.github/workflows/x.yml' }),
    ).toMatchObject({
      ok: false,
      reason: 'sensitive_path',
    });
    expect(policy.check('repo.write_file', { path: 'src/../.git/config' })).toMatchObject({
      ok: false,
      hard: true,
    });
  });

  it('do-not-touch applies after resolving `..`', () => {
    const policy = new PolicyEngine({ ...base, agentDoNotTouch: ['docs/BACKLOG.md'] });
    expect(policy.check('repo.write_file', { path: 'src/../docs/BACKLOG.md' })).toMatchObject({
      ok: false,
      refuse: true,
    });
  });

  it('refuses paths that resolve outside the workspace', () => {
    const policy = new PolicyEngine(base);
    for (const path of ['../x.ts', 'a/../../x.ts', '..', 'a/..']) {
      expect(policy.check('repo.write_file', { path })).toMatchObject({ ok: false, hard: true });
    }
  });

  it('the commit gate resolves staged and declared paths too', async () => {
    const policy = new PolicyEngine({ ...base, agentWritablePaths: ['docs/**'] });
    expect(
      policy.check('repo.git.commit', { message: 'x', paths: ['docs/../src/a.ts'] }),
    ).toMatchObject({
      ok: false,
      refuse: true,
    });
  });
});
