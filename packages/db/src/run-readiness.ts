import type { Tx } from './client.js';
import {
  ORG_SPEND_LIMIT_SELECT,
  effectiveMonthlySpendLimit,
  orgMonthToDateSpendUsd,
  spendLimitReachedMessage,
  spendLimitStatus,
} from './org-spend-limit.js';

/**
 * Loads the facts `evaluateRunReadiness` (`@mergecrew/domain`) needs:
 * org and project pause, the org's monthly spend limit, runner profile
 * and checked-in runners, LLM providers and profiles, repo, dev deploy
 * target and lifecycle.
 *
 * The shape matches the domain's `RunReadinessFacts` minus what depends
 * on the deployment's environment (built-in runner trust, the stub agent,
 * demo mode), which the caller adds. Queries run one after another: they
 * share one transaction client, which must not run two at once.
 *
 * Imports only types and the spend-limit helpers (which import only
 * types), so tests that mock `@mergecrew/db` can load the real loader
 * from `@mergecrew/db/run-readiness`.
 */

/**
 * How recently a self-hosted runner must have checked in to count as
 * online. A healthy runner calls the API at least every ~35 s while idle
 * (the 30 s `/v1/runner-agent/poll` long-poll, plus a 5 s backoff after
 * an error) and after every sandbox op while it works on a step. Every
 * call bumps `lastSeenAt`. The longest op the API waits for is 15
 * minutes, so a runner quiet for longer than that is offline.
 */
export const RUNNER_ONLINE_WINDOW_MS = 15 * 60_000;

export interface LoadedRunReadinessOrgFacts {
  org: { runsPausedAt: Date | null; runsPauseReason: string | null };
  /**
   * The org's monthly spend limit (#888): reached when month-to-date
   * spend is at or over the limit in force. Same numbers as
   * `orgSpendLimitStatus`, so Run now, the status and the scheduler
   * agree with the runner and orchestrator.
   */
  spendLimit: { reached: boolean; message?: string };
  runner: {
    kind: string;
    /** Runners that checked in within `RUNNER_ONLINE_WINDOW_MS`. */
    checkedInAgents: number;
    /** The latest check-in of any runner, when none is online; else null. */
    lastCheckInAt: Date | null;
  };
  llm: {
    providers: Array<{
      id: string;
      kind: string;
      hasCredential: boolean;
      endpoint: string | null;
      models: string[];
    }>;
    profiles: Array<{ preferenceOrder: unknown }>;
  };
}

export interface LoadedRunReadinessProjectFacts {
  demo: boolean;
  runsPausedAt: Date | null;
  runsPauseReason: string | null;
  repoConnected: boolean;
  /** Connected, but switched off (installation no longer bound, or the repo left it). */
  repoDisabled: boolean;
  hasDevTarget: boolean;
  hasLifecycle: boolean;
}

export interface LoadedRunReadinessFacts extends LoadedRunReadinessOrgFacts {
  project: LoadedRunReadinessProjectFacts;
}

function declaredModels(capabilityOverrides: unknown): string[] {
  const models = (capabilityOverrides as { models?: unknown } | null)?.models;
  return Array.isArray(models) ? models.filter((m): m is string => typeof m === 'string') : [];
}

/** Org-level facts: pause, spend limit, runner, LLM. Null when the org doesn't exist. */
export async function loadRunReadinessOrgFacts(
  tx: Tx,
  organizationId: string,
  now: Date = new Date(),
): Promise<LoadedRunReadinessOrgFacts | null> {
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: {
      runsPausedAt: true,
      runsPauseReason: true,
      ...ORG_SPEND_LIMIT_SELECT,
    },
  });
  if (!org) return null;
  // Skip the month-to-date sum when the org turned its limit off.
  const limitOff = effectiveMonthlySpendLimit(org).source === 'off';
  const spent = limitOff ? 0 : await orgMonthToDateSpendUsd(tx, organizationId, now);
  const spend = spendLimitStatus(org, spent, now);
  const profile = await tx.runnerProfile.findUnique({
    where: { organizationId },
    select: { kind: true },
  });
  // Admin-enrolled runners only: a per-step token (GitHub Actions,
  // Fargate) is retired with its step and says nothing about a runner.
  const enrolled = { organizationId, revokedAt: null, boundStepId: null };
  const checkedInAgents = await tx.runnerAgent.count({
    where: {
      ...enrolled,
      lastSeenAt: { gte: new Date(now.getTime() - RUNNER_ONLINE_WINDOW_MS) },
    },
  });
  // None online: when did one last check in? ("runner offline since …")
  const lastSeen =
    checkedInAgents > 0
      ? null
      : await tx.runnerAgent.findFirst({
          where: { ...enrolled, lastSeenAt: { not: null } },
          orderBy: { lastSeenAt: 'desc' },
          select: { lastSeenAt: true },
        });
  const providers = await tx.llmProvider.findMany({
    where: { organizationId },
    select: {
      id: true,
      kind: true,
      endpoint: true,
      credentialCiphertext: true,
      capabilityOverrides: true,
    },
  });
  const profiles = await tx.llmProfile.findMany({
    where: { organizationId },
    select: { preferenceOrder: true },
  });
  return {
    org: { runsPausedAt: org.runsPausedAt, runsPauseReason: org.runsPauseReason },
    spendLimit: spend.reached
      ? { reached: true, message: spendLimitReachedMessage(spend) }
      : { reached: false },
    runner: {
      kind: profile?.kind ?? 'none',
      checkedInAgents,
      lastCheckInAt: lastSeen?.lastSeenAt ?? null,
    },
    llm: {
      providers: providers.map((p) => ({
        id: p.id,
        kind: p.kind,
        hasCredential: p.credentialCiphertext !== null,
        endpoint: p.endpoint,
        models: declaredModels(p.capabilityOverrides),
      })),
      profiles: profiles.map((p) => ({ preferenceOrder: p.preferenceOrder })),
    },
  };
}

/** Org plus project facts. Null when the org or the (live) project doesn't exist. */
export async function loadRunReadinessFacts(
  tx: Tx,
  organizationId: string,
  projectId: string,
  now: Date = new Date(),
): Promise<LoadedRunReadinessFacts | null> {
  const project = await tx.project.findFirst({
    where: { id: projectId, organizationId, deletedAt: null },
    select: {
      demo: true,
      runsPausedAt: true,
      runsPauseReason: true,
      connectedRepo: { select: { disabledAt: true } },
      deployTargets: { where: { kind: 'dev' }, select: { kind: true } },
      lifecycles: { select: { id: true }, take: 1 },
    },
  });
  if (!project) return null;
  const org = await loadRunReadinessOrgFacts(tx, organizationId, now);
  if (!org) return null;
  return {
    ...org,
    project: {
      demo: project.demo,
      runsPausedAt: project.runsPausedAt,
      runsPauseReason: project.runsPauseReason,
      repoConnected: project.connectedRepo != null,
      repoDisabled: project.connectedRepo?.disabledAt != null,
      hasDevTarget: project.deployTargets.length > 0,
      hasLifecycle: project.lifecycles.length > 0,
    },
  };
}
