/**
 * Built-in path rules (#887): one table behind the default blast-radius
 * deny list, the default risk-score sensitive list and the policy
 * engine's built-in hard blocks and approval gates.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_DENIED_PATHS,
  DEFAULT_RISK_SENSITIVE_PATHS,
  DEPLOY_SENSITIVE_CATEGORIES,
  NO_AUTO_PROMOTE_CATEGORIES,
  PATH_RULES,
  matchPathRule,
  type PathRuleLevel,
} from '../src/path-rules.js';
import { checkBlastRadius } from '../src/blast-radius.js';
import { computeRiskScore } from '../src/risk-score.js';
import { validatePathGlob } from '../src/path-glob.js';
import { DEFAULT_MERGECREW_YAML } from '../src/default-mergecrew-yaml.js';

type Expect = PathRuleLevel | 'none';

/** path → expected level. `none` = an agent edits it like any source file. */
const CASES: Array<[string, Expect]> = [
  // Env files, except checked-in templates.
  ['.env', 'secret'],
  ['.env.local', 'secret'],
  ['apps/api/.env.production', 'secret'],
  ['.envrc', 'secret'],
  ['.env.example', 'none'],
  ['apps/api/.env.example', 'none'],
  ['.env.sample', 'none'],
  ['.env.template', 'none'],
  // Keys and certificates.
  ['id_rsa', 'secret'],
  ['deploy/id_ed25519.pub', 'secret'],
  ['certs/server.pem', 'secret'],
  ['config/master.key', 'secret'],
  ['tls/ca.crt', 'secret'],
  ['android/app/release.keystore', 'secret'],
  ['android/release.jks', 'secret'],
  ['certs/client.p12', 'secret'],
  // Credential and secret files.
  ['secrets/prod.yaml', 'secret'],
  ['deploy/secrets/db.env', 'secret'],
  ['config/secrets.yml', 'secret'],
  ['credentials.json', 'secret'],
  ['k8s/db-secret.yaml', 'secret'],
  ['k8s/app.secrets.yml', 'secret'],
  ['.npmrc', 'secret'],
  ['frontend/.npmrc', 'secret'],
  ['.pypirc', 'secret'],
  ['.netrc', 'secret'],
  ['.aws/credentials', 'secret'],
  ['.docker/config.json', 'secret'],
  // Terraform state.
  ['terraform/terraform.tfstate', 'secret'],
  ['terraform/terraform.tfstate.backup', 'secret'],
  ['infra/.terraform/providers/x', 'secret'],
  // CI.
  ['.github/workflows/ci.yml', 'review'],
  ['.github/actions/setup/action.yml', 'review'],
  ['.github/CODEOWNERS', 'review'],
  ['.gitlab-ci.yml', 'review'],
  ['.circleci/config.yml', 'review'],
  ['Jenkinsfile', 'review'],
  ['ci/Jenkinsfile', 'review'],
  ['azure-pipelines.yml', 'review'],
  ['bitbucket-pipelines.yml', 'review'],
  ['.drone.yml', 'review'],
  ['cloudbuild.yaml', 'review'],
  // Containers and infrastructure.
  ['Dockerfile', 'review'],
  ['apps/web/Dockerfile', 'review'],
  ['infra/docker/Dockerfile.runner', 'review'],
  ['docker-compose.yml', 'review'],
  ['docker-compose.prod.yml', 'review'],
  ['compose.yaml', 'review'],
  ['.devcontainer/devcontainer.json', 'review'],
  ['terraform/main.tf', 'review'],
  ['infra/prod.tfvars', 'review'],
  ['infra/terragrunt.hcl', 'review'],
  ['Pulumi.yaml', 'review'],
  // Mergecrew's own repo config.
  ['mergecrew.yaml', 'review'],
  ['mergecrew.yml', 'review'],
  ['services/api/mergecrew.yaml', 'review'],
  ['.mergecrew.yaml', 'review'],
  ['.mergecrew/skills.yaml', 'review'],
  ['docs/mergecrew.md', 'none'],
  // Database migrations: reviewed, not forbidden.
  ['db/migrations/0001_init.sql', 'review'],
  ['migrations/001.py', 'review'],
  ['app/migrations/0002_auto.py', 'review'],
  ['alembic/versions/abc.py', 'review'],
  ['db/migrate/20240101_add_users.rb', 'review'],
  ['src/main/resources/db/migration/V1__init.sql', 'review'],
  ['packages/db/prisma/migrations/20260101_x/migration.sql', 'review'],
  // Auth and billing code.
  ['apps/api/src/auth/session.ts', 'review'],
  ['src/billing/invoice.ts', 'review'],
  // Risk score only.
  ['pnpm-lock.yaml', 'risk'],
  ['apps/web/package-lock.json', 'risk'],
  ['poetry.lock', 'risk'],
  ['go.sum', 'risk'],
  ['Cargo.lock', 'risk'],
  ['src/config/flags.ts', 'risk'],
  ['queries/report.sql', 'risk'],
  // Ordinary source: never flagged.
  ['src/migration-helper.ts', 'none'],
  ['src/migrations.ts', 'none'],
  ['src/secrets/vault.ts', 'none'],
  ['src/credentials.ts', 'none'],
  ['src/id_rsa_parser.ts', 'none'],
  ['src/DockerfileParser.ts', 'none'],
  ['src/oauth/callback.ts', 'none'],
  ['docs/terraform.md', 'none'],
  ['package.json', 'none'],
  ['README.md', 'none'],
  ['src/index.ts', 'none'],
  ['apps/web/src/app/page.tsx', 'none'],
  ['test/api.test.ts', 'none'],
  ['composer.json', 'none'],
];

describe('built-in path rules', () => {
  it.each(CASES)('%s → %s', (path, expected) => {
    expect(matchPathRule(path)?.level ?? 'none').toBe(expected);
  });

  it('every glob is valid', () => {
    for (const r of PATH_RULES) expect(validatePathGlob(r.glob), r.glob).toBeNull();
  });

  it('mergecrew.yaml is never auto-promoted, other review paths follow the risk score', () => {
    const noPromote = (p: string) =>
      matchPathRule(p, { categories: NO_AUTO_PROMOTE_CATEGORIES }) !== undefined;
    expect(noPromote('mergecrew.yaml')).toBe(true);
    expect(noPromote('.mergecrew/config.yml')).toBe(true);
    expect(noPromote('.github/workflows/ci.yml')).toBe(false);
    expect(noPromote('src/index.ts')).toBe(false);
  });

  it('migrations gate with the migration reason, auth and billing with theirs', () => {
    expect(matchPathRule('db/migrations/0001.sql')?.reason).toBe('migration');
    expect(matchPathRule('src/auth/x.ts')?.reason).toBe('auth_path');
    expect(matchPathRule('src/billing/x.ts')?.reason).toBe('billing_path');
  });

  it('auto-deploy is blocked for CI, container, infra and agent-config edits only', () => {
    const deploy = (p: string) => matchPathRule(p, { categories: DEPLOY_SENSITIVE_CATEGORIES }) !== undefined;
    expect(deploy('.github/workflows/ci.yml')).toBe(true);
    expect(deploy('Dockerfile')).toBe(true);
    expect(deploy('terraform/main.tf')).toBe(true);
    expect(deploy('mergecrew.yaml')).toBe(true);
    expect(deploy('db/migrations/1.sql')).toBe(false);
    expect(deploy('src/auth/x.ts')).toBe(false);
  });
});

describe('default project lists come from the table', () => {
  const files = (paths: string[]) => ({ files: paths.map((path) => ({ path, additions: 1, deletions: 0 })) });

  it.each(CASES)('blast radius: %s (%s)', (path, expected) => {
    const r = checkBlastRadius(files([path]), {
      maxFilesChanged: 25,
      maxLinesChanged: 1000,
      deniedPaths: [...DEFAULT_DENIED_PATHS],
    });
    expect(r.ok, path).toBe(expected !== 'secret');
  });

  // Secret-level paths never get this far (denied above), so only the
  // other levels are pinned here.
  it.each(CASES.filter(([, e]) => e !== 'secret'))('risk score: %s (%s)', (path, expected) => {
    const hits = computeRiskScore(files([path]), [...DEFAULT_RISK_SENSITIVE_PATHS]).sensitiveHits.length;
    expect(hits, path).toBe(expected === 'none' ? 0 : 1);
  });

  const here = dirname(fileURLToPath(import.meta.url));
  const schema = readFileSync(resolve(here, '../../db/prisma/schema.prisma'), 'utf8');
  const columnDefault = (field: string): unknown => {
    const m = schema.match(new RegExp(`\\n\\s*${field}\\s+Json\\s+@default\\("((?:[^"\\\\]|\\\\.)*)"\\)`));
    if (!m) throw new Error(`no default for ${field}`);
    return JSON.parse(m[1]!.replace(/\\"/g, '"'));
  };

  it('schema.prisma defaults match', () => {
    expect(columnDefault('deniedPaths')).toEqual(DEFAULT_DENIED_PATHS);
    expect(columnDefault('sensitivePaths')).toEqual(DEFAULT_RISK_SENSITIVE_PATHS);
  });

  it('the latest migrations that set them match', () => {
    const migration = (name: string) =>
      readFileSync(resolve(here, `../../db/prisma/migrations/${name}/migration.sql`), 'utf8');
    const defaults = (sql: string, column: string) =>
      [...sql.matchAll(new RegExp(`"${column}" set default '([^']*)'`, 'g'))].map((m) =>
        JSON.parse(m[1]!),
      );
    expect(defaults(migration('20261204120000_sensitive_path_defaults'), 'denied_paths')).toEqual([
      DEFAULT_DENIED_PATHS,
    ]);
    expect(
      defaults(migration('20261206090000_agent_config_sensitive_path'), 'sensitive_paths'),
    ).toEqual([DEFAULT_RISK_SENSITIVE_PATHS]);
  });

  it('the default lifecycle adds no second list', () => {
    const cfg = parseYaml(DEFAULT_MERGECREW_YAML) as { lifecycle: { human_gates: { sensitive_path_patterns: string[] } } };
    expect(cfg.lifecycle.human_gates.sensitive_path_patterns).toEqual([]);
  });
});
