import {
  appBotLoginFromEnv,
  approvalLabelOrDefault,
  type GitHubTrustPolicy,
  type TrustCache,
} from '@mergecrew/domain';

/**
 * Per-run caches for trusted-only intake permission lookups (login →
 * has write access). One run spans many steps in this process; the
 * cache lives as long as the run is among the most recent ones seen.
 */
const MAX_RUNS = 50;
const runCaches = new Map<string, TrustCache>();

export function trustCacheForRun(runId: string): TrustCache {
  let c = runCaches.get(runId);
  if (c) {
    // Refresh recency.
    runCaches.delete(runId);
    runCaches.set(runId, c);
    return c;
  }
  c = new Map();
  runCaches.set(runId, c);
  while (runCaches.size > MAX_RUNS) {
    const oldest = runCaches.keys().next().value as string;
    runCaches.delete(oldest);
  }
  return c;
}

/**
 * Trusted-only intake policy for a run: the project's approval label
 * (tracker config `approvalLabel`, default `mergecrew:ready`), the App's
 * bot login and the run's permission cache.
 */
export function intakePolicyForRun(
  runId: string,
  trackerConfig: unknown,
  env: Record<string, string | undefined> = process.env,
): Required<GitHubTrustPolicy> & { cache: TrustCache } {
  return {
    approvalLabel: approvalLabelOrDefault((trackerConfig as { approvalLabel?: unknown } | null)?.approvalLabel),
    appBotLogin: appBotLoginFromEnv(env),
    cache: trustCacheForRun(runId),
  };
}
