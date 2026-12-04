#!/usr/bin/env node
/**
 * `.env.example` drift check (#892).
 *
 * `.env.example` is the operator's reference for every variable the
 * deployment reads. It drifts in two directions: code starts reading a
 * new variable nobody documents, or a documented variable stops being
 * read and keeps misleading operators. This script fails on both.
 *
 * Consumers it detects:
 *   - JS/TS runtime code (apps/*\/src, packages/*\/src and a few config
 *     files): `process.env.X`, `process.env['X']`,
 *     `const { X } = process.env`, `env.X` on an injected env object
 *     (`env`, `procEnv`, ... = process.env), `env[NAME]` where
 *     `const NAME = 'X'` in the same file, and the repo's lookup
 *     helpers (`requireEnv('X')`, `requireWebhookSecret('X', ...)`,
 *     `requireOrDefault('X', ...)`).
 *   - docker-compose*.yml `${X}` / `${X:-default}` interpolation (the
 *     operator sets these in the same .env).
 *   - Dev / deploy scripts: scripts/*.sh (`$X`, `${X}`, `env_value X`)
 *     and scripts/*.ts|mjs (same JS patterns). Shell variables and
 *     environment variables look the same, and these scripts are not
 *     the deployment, so script reads only count as "consumed" for keys
 *     already documented; they never make a key "required".
 *
 * Documented keys: every `KEY=` line in `.env.example`, including
 * commented-out examples (`# KEY=value`) for optional settings.
 *
 * Fails (exit 1) when:
 *   - a variable is read by runtime code or compose but is not
 *     documented (and not in ALLOWLIST_UNDOCUMENTED), or
 *   - a documented variable is read by nothing (and not in
 *     ALLOWLIST_UNREAD).
 *
 * Dependency-free on purpose. Run via `pnpm lint:env-example` (root) or
 * as a CI step (see `.github/workflows/ci.yml` § "Env example drift").
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_EXAMPLE = '.env.example';

// --- Where runtime code lives ---------------------------------------

const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  'generated',
  '__generated__',
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  'fixtures',
]);
const TEST_FILE = /\.(spec|test|e2e-spec)\.[cm]?[jt]sx?$/;

// Workspaces that are not part of the deployment, so their variables
// do not belong in the deployment's .env:
const SKIP_WORKSPACES = new Set([
  // CI / dev tooling, configured by the workflow that runs it.
  'apps/dogfood-smoke',
  'apps/e2e-loop',
  'apps/eval-runner',
  'packages/eval-fixtures',
  // Bring-your-own runner agent: runs on the customer's machine with
  // its own flags / env, documented in apps/runner-agent/README.md.
  'apps/runner-agent',
  // Published API client SDK: its env reads (API key, webhook secret)
  // are the SDK user's, not the deployment's.
  'packages/sdk-ts',
]);

// Runtime config files outside src/.
const EXTRA_FILES = ['apps/web/next.config.mjs', 'packages/db/prisma.config.ts'];

// --- Allowlists -----------------------------------------------------

// Read by runtime code, intentionally NOT in .env.example.
const ALLOWLIST_UNDOCUMENTED = new Map([
  // Platform / runtime-provided, never set by the operator in .env.
  ['PATH', 'platform: set by the OS'],
  ['LANG', 'platform: locale, passed through to git'],
  ['TMPDIR', 'platform: OS temp dir'],
  ['HOSTNAME', 'platform: set by the container runtime'],
  ['NEXT_RUNTIME', 'platform: set by Next.js'],
  ['NEXT_PHASE', 'platform: set by Next.js during build'],
  ['KUBERNETES_SERVICE_HOST', 'platform: injected by Kubernetes'],
  ['COMPOSE_PROJECT_NAME', 'platform: only sniffed to detect a compose deploy'],
  // Baked into an image, not an operator setting.
  ['MERGECREW_RUNNER_IMAGE_VARIANT', 'image: ENV in the slim runner Dockerfile target'],
  // Set by the runner entrypoint for the environment handoff, not by the operator.
  ['MERGECREW_ENV_FILE', 'internal: set by infra/docker/runner-entrypoint.sh'],
  // Alias of a documented key.
  ['AUTH_SECRET', 'alias: Auth.js name for NEXTAUTH_SECRET, which is documented'],
  // Legacy names read only to log that they are ignored.
  ['MERGECREW_TRUSTED_ORG_SLUGS', 'legacy: read only to warn it is ignored'],
  ['MERGECREW_OWNER_ORG_SLUG', 'legacy: read only to warn it is ignored'],
  // Test / CI only.
  ['MERGECREW_E2E_LOCAL_API_KEY', 'test-only: local e2e harness API key'],
  ['MERGECREW_AGENT_STUB', 'test-only: e2e agent stub; MERGECREW_DEMO_MODE is the operator knob'],
]);

// Documented in .env.example but consumed outside the scanned sources
// (and not detectable automatically).
const ALLOWLIST_UNREAD = new Map([
  [
    'RUNNER_SANDBOX_MAX_PIDS',
    'read through value(env, NAME) in apps/runner/src/sandbox-policy-env.ts',
  ],
  [
    'RUNNER_SANDBOX_MAX_TIMEOUT',
    'read through value(env, NAME) in apps/runner/src/sandbox-policy-env.ts',
  ],
  [
    'RUNNER_SANDBOX_MAX_LIFETIME',
    'read through value(env, NAME) in apps/runner/src/sandbox-policy-env.ts',
  ],
  [
    'RUNNER_SANDBOX_MAX_DISK',
    'read through value(env, NAME) in apps/runner/src/sandbox-policy-env.ts',
  ],
  [
    'RUNNER_WORK_MIN_FREE_DISK',
    'read through value(env, NAME) in apps/runner/src/sandbox-policy-env.ts',
  ],
  [
    'RUNNER_SANDBOX_IMAGE_REGISTRIES',
    'read through value(env, NAME) in apps/runner/src/sandbox-policy-env.ts',
  ],
]);

// --- Helpers --------------------------------------------------------

/** Drop block comments and whole-line `//` comments (keep URLs in strings). */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const NAME = '[A-Za-z_][A-Za-z0-9_]*';
const UPPER = '[A-Z][A-Z0-9_]*';
const JS_PATTERNS = [
  // process.env.X / process.env?.X
  new RegExp(`\\bprocess\\.env\\??\\.(${NAME})`, 'g'),
  // process.env['X'] / process.env?.["X"]
  new RegExp(`\\bprocess\\.env(?:\\?\\.)?\\[\\s*['"\`](${NAME})['"\`]\\s*\\]`, 'g'),
  // env.X / procEnv?.X on an injected env object (UPPER_CASE keys only)
  new RegExp(`\\b[A-Za-z_$]*[eE]nv\\??\\.(${UPPER})\\b(?!\\s*=[^=])`, 'g'),
  // env['X'] on an injected env object
  new RegExp(`\\b[A-Za-z_$]*[eE]nv(?:\\?\\.)?\\[\\s*['"\`](${UPPER})['"\`]\\s*\\]`, 'g'),
  // Lookup helpers that take the variable name as first argument.
  new RegExp(
    `\\b(?:requireEnv|requireWebhookSecret|requireOrDefault)\\(\\s*['"\`](${UPPER})['"\`]`,
    'g',
  ),
];
// const { A, B: b, C = 'x', ...rest } = process.env
const DESTRUCTURE = /\{([^{}]*)\}\s*=\s*process\.env\b/g;
// const NAME = 'X' ... env[NAME] / process.env[NAME]
const NAME_CONST = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g;
const ENV_INDEX = /\b[A-Za-z_$]*[eE]nv(?:\?\.)?\[\s*([A-Za-z_$][\w$]*)\s*\]/g;

/** @type {Map<string, Set<string>>} key -> files that read it */
const runtimeReads = new Map();
const composeReads = new Map();
const scriptReads = new Map();

function add(map, key, file) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(file);
}

function scanJsFile(rel, into = runtimeReads) {
  const src = stripComments(readFileSync(path.join(ROOT, rel), 'utf8'));
  for (const re of JS_PATTERNS) {
    for (const m of src.matchAll(re)) add(into, m[1], rel);
  }
  for (const m of src.matchAll(DESTRUCTURE)) {
    for (const part of m[1].split(',')) {
      const key = part
        .trim()
        .replace(/^\.\.\..*$/, '')
        .split(/[:=]/)[0]
        .trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) add(into, key, rel);
    }
  }
  const consts = new Map([...src.matchAll(NAME_CONST)].map((m) => [m[1], m[2]]));
  for (const m of src.matchAll(ENV_INDEX)) {
    if (consts.has(m[1])) add(into, consts.get(m[1]), rel);
  }
}

function walk(relDir, visit) {
  const abs = path.join(ROOT, relDir);
  if (!existsSync(abs)) return;
  for (const name of readdirSync(abs)) {
    if (SKIP_DIR_NAMES.has(name)) continue;
    const rel = path.join(relDir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) walk(rel, visit);
    else visit(rel);
  }
}

// --- Scan -----------------------------------------------------------

for (const group of ['apps', 'packages']) {
  for (const ws of readdirSync(path.join(ROOT, group))) {
    const wsRel = `${group}/${ws}`;
    if (SKIP_WORKSPACES.has(wsRel)) continue;
    walk(`${wsRel}/src`, (rel) => {
      if (SOURCE_EXT.test(rel) && !rel.endsWith('.d.ts') && !TEST_FILE.test(rel)) scanJsFile(rel);
    });
  }
}
for (const rel of EXTRA_FILES) if (existsSync(path.join(ROOT, rel))) scanJsFile(rel);

const COMPOSE_VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)/g;
for (const name of readdirSync(ROOT)) {
  if (!/^docker-compose.*\.ya?ml$/.test(name)) continue;
  const src = readFileSync(path.join(ROOT, name), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  for (const m of src.matchAll(COMPOSE_VAR)) add(composeReads, m[1], name);
}

const SHELL_VAR = /\$\{?([A-Za-z_][A-Za-z0-9_]*)|\benv_value\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const SELF = path.relative(ROOT, fileURLToPath(import.meta.url));
walk('scripts', (rel) => {
  if (rel.endsWith('.sh')) {
    const src = readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(SHELL_VAR)) add(scriptReads, m[1] ?? m[2], rel);
  } else if (SOURCE_EXT.test(rel) && rel !== SELF) {
    scanJsFile(rel, scriptReads);
  }
});

// --- Documented keys ------------------------------------------------

const documented = new Map(); // key -> line number
const exampleLines = readFileSync(path.join(ROOT, ENV_EXAMPLE), 'utf8').split('\n');
exampleLines.forEach((line, i) => {
  const m = /^\s*(?:#\s*)?(?:export\s+)?([A-Z][A-Z0-9_]*)=/.exec(line);
  if (m && !documented.has(m[1])) documented.set(m[1], i + 1);
});

// --- Compare --------------------------------------------------------

const undocumented = [];
for (const [key, files] of [...runtimeReads, ...composeReads].sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  if (documented.has(key) || ALLOWLIST_UNDOCUMENTED.has(key)) continue;
  if (undocumented.some((u) => u.key === key)) continue;
  const all = new Set([...(runtimeReads.get(key) ?? []), ...(composeReads.get(key) ?? [])]);
  undocumented.push({ key, files: [...all].sort() });
}

const unread = [];
for (const [key, line] of documented) {
  if (runtimeReads.has(key) || composeReads.has(key) || scriptReads.has(key)) continue;
  if (ALLOWLIST_UNREAD.has(key)) continue;
  unread.push({ key, line });
}

// Stale allowlist entries hide future drift; flag them too.
const staleAllow = [];
for (const key of ALLOWLIST_UNDOCUMENTED.keys()) {
  if (documented.has(key)) staleAllow.push(`${key} (ALLOWLIST_UNDOCUMENTED, but it is documented)`);
  else if (!runtimeReads.has(key) && !composeReads.has(key)) {
    staleAllow.push(`${key} (ALLOWLIST_UNDOCUMENTED, but nothing reads it)`);
  }
}
for (const key of ALLOWLIST_UNREAD.keys()) {
  if (!documented.has(key)) staleAllow.push(`${key} (ALLOWLIST_UNREAD, but it is not documented)`);
  else if (runtimeReads.has(key) || composeReads.has(key) || scriptReads.has(key)) {
    staleAllow.push(`${key} (ALLOWLIST_UNREAD, but it is read)`);
  }
}

if (undocumented.length || unread.length || staleAllow.length) {
  if (undocumented.length) {
    console.error(`\n${ENV_EXAMPLE} drift: read by the code but not documented:\n`);
    for (const u of undocumented) {
      const shown = u.files.slice(0, 3).join(', ') + (u.files.length > 3 ? ', ...' : '');
      console.error(`  ${u.key}  (${shown})`);
    }
    console.error(
      `\nFix: add each key to ${ENV_EXAMPLE} under its section with a one-line comment and a\n` +
        'safe placeholder (empty or an obviously fake value; a commented-out `# KEY=default`\n' +
        'is fine for optional settings). Test-only, tooling-only or platform-provided\n' +
        'variables go in ALLOWLIST_UNDOCUMENTED in scripts/check-env-example.mjs with a reason.',
    );
  }
  if (unread.length) {
    console.error(`\n${ENV_EXAMPLE} drift: documented but read by nothing:\n`);
    for (const u of unread) console.error(`  ${u.key}  (${ENV_EXAMPLE}:${u.line})`);
    console.error(
      `\nFix: remove the key from ${ENV_EXAMPLE}, or, when it is consumed somewhere this\n` +
        'script cannot see, add it to ALLOWLIST_UNREAD in scripts/check-env-example.mjs\n' +
        'with a reason.',
    );
  }
  if (staleAllow.length) {
    console.error('\nStale allowlist entries in scripts/check-env-example.mjs:\n');
    for (const s of staleAllow) console.error(`  ${s}`);
  }
  console.error('');
  process.exit(1);
}

console.log(
  `${ENV_EXAMPLE} ok — ${documented.size} documented keys match runtime code, compose and scripts`,
);
