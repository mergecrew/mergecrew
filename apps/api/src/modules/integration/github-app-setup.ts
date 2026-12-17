import { isDevAutoLoginEnabled } from '../../common/secrets.js';

/**
 * What this instance can do to connect a repo (#873): whether a GitHub
 * App is configured, and whether a repo may be typed in by hand.
 *
 * Every part of the App is needed for the install round trip: the slug
 * picks the App GitHub installs, the OAuth client checks the installing
 * user on the way back, and the App id and private key list the repos
 * the installation can reach. An instance without its own App must not
 * fall back to someone else's (`github.com/apps/mergecrew`), whose
 * callback goes to another deployment.
 */

type Env = Record<string, string | undefined>;

export interface GitHubAppSetup {
  configured: boolean;
  /** Environment variables still to set on the API, in setup order. */
  missing: string[];
}

const set = (v: string | undefined) => Boolean(v?.trim());

export function githubAppSetup(env: Env = process.env): GitHubAppSetup {
  const missing: string[] = [];
  if (!set(env.GITHUB_APP_SLUG)) missing.push('GITHUB_APP_SLUG');
  if (!set(env.GITHUB_APP_ID)) missing.push('GITHUB_APP_ID');
  if (!set(env.GITHUB_APP_PRIVATE_KEY) && !set(env.GITHUB_APP_PRIVATE_KEY_FILE)) {
    missing.push('GITHUB_APP_PRIVATE_KEY_FILE');
  }
  if (!set(env.GITHUB_APP_CLIENT_ID)) missing.push('GITHUB_APP_CLIENT_ID');
  if (!set(env.GITHUB_APP_CLIENT_SECRET)) missing.push('GITHUB_APP_CLIENT_SECRET');
  return { configured: missing.length === 0, missing };
}

/** Whether the deployment runs in demo mode: agent steps return canned output. */
export function demoModeEnabled(env: Env = process.env): boolean {
  return env.MERGECREW_DEMO_MODE === '1';
}

/**
 * Whether a typed `owner/repo` may be connected without a GitHub App
 * installation (the `'manual'` placeholder). Only in dev mode, where it
 * is a local-development shortcut, and never in demo mode: there it would
 * complete the wizard's repo step for a repo no run can push to.
 */
export function manualRepoAllowed(env: Env = process.env): boolean {
  return isDevAutoLoginEnabled(env) && !demoModeEnabled(env);
}
