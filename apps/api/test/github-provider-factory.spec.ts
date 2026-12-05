/**
 * Guard: every GitHub App provider must enforce the org ↔ installation
 * binding before it mints a token.
 *
 *   - `new GitHubProvider(` / `new GitHubActionsProvider(` may only appear
 *     inside their own packages (where the bound factories live).
 *   - The bound factories (`createBoundGitHubProvider`,
 *     `createBoundGitHubActionsProvider`) may only be called from the
 *     reviewed wiring points below, each of which passes an
 *     `authorizeInstallation` tied to the row's org (or a deny-all /
 *     pinned one for parse-only / operator-CLI use).
 *
 * Adding a new construction anywhere else fails this test: route it
 * through `githubProviderForOrg` / `githubActionsProviderForOrg`
 * (apps/api/src/common/github-providers.ts) or extend the list with a
 * reviewed justification.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(__dirname, '../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', 'coverage', 'test', '__tests__']);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.(spec|test)\.[mc]?[tj]sx?$/.test(name)) out.push(p);
  }
  return out;
}

const files = [...sourceFiles(path.join(REPO, 'apps')), ...sourceFiles(path.join(REPO, 'packages'))].map((f) =>
  path.relative(REPO, f).split(path.sep).join('/'),
);

function callers(pattern: RegExp): string[] {
  return files.filter((f) => pattern.test(readFileSync(path.join(REPO, f), 'utf8'))).sort();
}

describe('GitHub App provider construction', () => {
  it('scans a non-trivial source tree', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain('apps/runner/src/step.ts');
  });

  it('only the adapter packages construct providers directly', () => {
    expect(callers(/new\s+GitHubProvider\s*\(/)).toEqual(['packages/adapters-vcs/src/github.ts']);
    expect(callers(/new\s+GitHubActionsProvider\s*\(/)).toEqual(['packages/adapters-deploy/src/github-actions.ts']);
  });

  it('bound factories are only wired from reviewed call sites', () => {
    expect(callers(/createBoundGitHubProvider\s*\(/)).toEqual([
      'apps/api/src/common/github-providers.ts', // githubProviderForOrg: installationAuthorizer(org)
      'apps/api/src/modules/webhook/github-webhook.controller.ts', // parse-only, deny-all authorizer
      'apps/dogfood-smoke/src/main.ts', // operator CLI, pinned to $INSTALLATION_ID
      'apps/orchestrator/src/github-issue-client.ts', // installationAuthorizerForOrg(project org)
      'apps/orchestrator/src/lifecycle-sync.ts', // installationAuthorizerForOrg(run org)
      'apps/runner/src/step.ts', // installationAuthorizerForOrg(run org)
      'packages/adapters-vcs/src/github.ts', // definition
    ]);
    expect(callers(/createBoundGitHubActionsProvider\s*\(/)).toEqual([
      'apps/api/src/common/github-actions-provider.ts', // githubActionsProviderForOrg: installationAuthorizer(org)
      'apps/dogfood-smoke/src/main.ts',
      'apps/runner/src/dev-deploy.ts', // selectDevDeployProvider: installationAuthorizerForOrg(run org)
      'packages/adapters-deploy/src/github-actions.ts',
    ]);
  });

  it('the API factories always pass the org binding authorizer', () => {
    for (const f of ['apps/api/src/common/github-providers.ts', 'apps/api/src/common/github-actions-provider.ts']) {
      const src = readFileSync(path.join(REPO, f), 'utf8');
      const calls = src.match(/createBound\w+\(\{[^}]*\}/g) ?? [];
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/authorizeInstallation: installationAuthorizer\(prisma, organizationId\)/);
    }
  });
});
