import picomatch from 'picomatch';
import type { GateReason } from './gates.js';

/**
 * Built-in path rules: the one table behind every default list of
 * "paths an agent must not touch, or not touch without a human".
 *
 * Each rule has a level:
 *
 *   - `secret`: secrets, keys and credentials. An agent can never write or
 *     commit them (hard block in the policy engine), and they are in the
 *     default blast-radius deny list, so a changeset touching one is never
 *     pushed.
 *   - `review`: CI, containers, infrastructure, Mergecrew's own repo config
 *     (`mergecrew.yaml`), database migrations, auth and billing code. Normal work, but a human approves an agent's write
 *     or commit before it goes through, and each hit raises the risk score
 *     (default `sensitivePaths`).
 *   - `risk`: lockfiles, config and SQL. Only raises the risk score.
 *
 * Derived from this table:
 *   - `DEFAULT_DENIED_PATHS` → `projects.denied_paths` default (blast radius)
 *   - `DEFAULT_RISK_SENSITIVE_PATHS` → `projects.sensitive_paths` default (risk score)
 *   - the policy engine's built-in hard blocks and approval gates
 *   - `DEPLOY_SENSITIVE_CATEGORIES` → no auto-deploy for CI / container / infra /
 *     agent-config edits
 *
 * Globs use picomatch with `dot: true` (repo-relative, `/` separators).
 * Project settings can still add to or relax the two stored lists; the
 * policy engine's built-in rules always apply.
 */

export type PathRuleLevel = 'secret' | 'review' | 'risk';

export type PathRuleCategory =
  | 'env'
  | 'keys'
  | 'credentials'
  | 'infra_state'
  | 'ci'
  | 'container'
  | 'infra'
  | 'agent_config'
  | 'migrations'
  | 'auth'
  | 'billing'
  | 'lockfile'
  | 'config';

export interface PathRule {
  glob: string;
  level: PathRuleLevel;
  category: PathRuleCategory;
  /** Gate reason reported when the policy engine stops an agent on this rule. */
  reason: GateReason;
}

const rule = (level: PathRuleLevel, category: PathRuleCategory, reason: GateReason) => (glob: string): PathRule => ({
  glob,
  level,
  category,
  reason,
});

const secret = (category: PathRuleCategory) => rule('secret', category, 'sensitive_path');

export const PATH_RULES: readonly PathRule[] = [
  // Env files, except the checked-in templates (.env.example and friends).
  secret('env')('**/.env!(.example|.sample|.template|.dist)'),
  // Private keys, certificates and keystores.
  secret('keys')('**/*.{pem,key,p12,pfx,jks,keystore,ppk,crt,cer}'),
  secret('keys')('**/{id_rsa,id_dsa,id_ecdsa,id_ed25519}{,.pub}'),
  // Credential and secret files (not source files that merely mention
  // them: `src/secrets/vault.ts` or `credentials.ts` stay editable).
  secret('credentials')('**/secrets/**/*.{json,yml,yaml,toml,env,ini,txt,properties,conf,cfg,enc}'),
  secret('credentials')('**/{secret,secrets,credentials}.{json,yml,yaml,toml,env,ini,txt}'),
  secret('credentials')('**/*{-,_,.}secret{,s}.{yml,yaml}'),
  secret('credentials')('**/{.npmrc,.pypirc,.netrc,.pgpass,.git-credentials,.dockercfg}'),
  secret('credentials')('**/.aws/credentials'),
  secret('credentials')('**/.docker/config.json'),
  // Terraform state holds resource secrets in plain text.
  secret('infra_state')('**/*.tfstate{,.*}'),
  secret('infra_state')('**/.terraform/**'),

  // CI: what runs with the repo's deploy secrets.
  ...[
    '.github/workflows/**',
    '.github/actions/**',
    '**/action.{yml,yaml}',
    '**/CODEOWNERS',
    '.gitea/workflows/**',
    '.forgejo/workflows/**',
    '**/.gitlab-ci.yml',
    '.circleci/**',
    '.buildkite/**',
    '**/Jenkinsfile',
    'azure-pipelines.yml',
    'bitbucket-pipelines.yml',
    '.travis.yml',
    '.drone.yml',
    '.woodpecker.yml',
    '.woodpecker/**',
    'appveyor.yml',
    '**/cloudbuild.{yml,yaml}',
    '**/buildspec.{yml,yaml}',
  ].map(rule('review', 'ci', 'sensitive_path')),
  // Containers.
  ...[
    '**/Dockerfile{,.*}',
    '**/*.{Dockerfile,dockerfile}',
    '**/docker-compose*.{yml,yaml}',
    '**/compose{,.*}.{yml,yaml}',
    '.devcontainer/**',
  ].map(rule('review', 'container', 'sensitive_path')),
  // Infrastructure as code.
  ...['**/*.{tf,tfvars,hcl}', '**/*.tf.json', '**/Pulumi*.{yml,yaml}'].map(rule('review', 'infra', 'sensitive_path')),
  // Mergecrew's own repo config. `mergecrew.yaml` sets the agents' setup
  // commands, sandbox image, egress, custom skills, do-not-touch lists and
  // human gates for every later run, so an agent never changes it without
  // a human.
  ...['**/mergecrew.{yml,yaml}', '**/.mergecrew.{yml,yaml}', '**/.mergecrew/**'].map(
    rule('review', 'agent_config', 'sensitive_path'),
  ),
  // Database migrations: reviewed, not forbidden, so engineers can ship them.
  ...['**/migrations/**', '**/db/migrate/**', '**/db/migration/**', '**/alembic/**'].map(
    rule('review', 'migrations', 'migration'),
  ),
  ...['**/auth/**', '**/sessions/**', '**/passwords/**'].map(rule('review', 'auth', 'auth_path')),
  ...['**/billing/**', '**/payments/**', '**/invoice/**'].map(rule('review', 'billing', 'billing_path')),

  // Risk score only.
  rule(
    'risk',
    'lockfile',
    'sensitive_path',
  )(
    '**/{package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,yarn.lock,bun.lockb,bun.lock,Gemfile.lock,poetry.lock,Pipfile.lock,uv.lock,Cargo.lock,go.sum,composer.lock}',
  ),
  rule('risk', 'config', 'sensitive_path')('**/config/**'),
  rule('risk', 'config', 'sensitive_path')('**/*.sql'),
];

const globsAt = (...levels: PathRuleLevel[]) =>
  PATH_RULES.filter((r) => levels.includes(r.level)).map((r) => r.glob);

/** Default blast-radius deny list: a changeset touching one is never pushed. */
export const DEFAULT_DENIED_PATHS: readonly string[] = globsAt('secret');

/** Default risk-score sensitive list: each hit adds 10 to the score. */
export const DEFAULT_RISK_SENSITIVE_PATHS: readonly string[] = globsAt('review', 'risk');

/** A changeset touching these categories is never auto-deployed. */
export const DEPLOY_SENSITIVE_CATEGORIES: readonly PathRuleCategory[] = [
  'ci',
  'container',
  'infra',
  'agent_config',
];

/** A changeset touching these categories is never auto-promoted, whatever its risk score. */
export const NO_AUTO_PROMOTE_CATEGORIES: readonly PathRuleCategory[] = ['agent_config'];

const compiled = PATH_RULES.map((r) => ({ rule: r, match: picomatch(r.glob, { dot: true }) }));

/**
 * First built-in rule matching `path` (repo-relative), optionally limited
 * to some levels or categories. Rules are checked in table order, so
 * `secret` rules win over `review` and `risk`.
 */
export function matchPathRule(
  path: string,
  opts: { levels?: readonly PathRuleLevel[]; categories?: readonly PathRuleCategory[] } = {},
): PathRule | undefined {
  for (const c of compiled) {
    if (opts.levels && !opts.levels.includes(c.rule.level)) continue;
    if (opts.categories && !opts.categories.includes(c.rule.category)) continue;
    if (c.match(path)) return c.rule;
  }
  return undefined;
}
