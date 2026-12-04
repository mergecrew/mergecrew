import type { Tx } from './client.js';
import {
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

export interface LoadedRunReadinessOrgFacts {
  org: { runsPausedAt: Date | null; runsPauseReason: string | null };
  /**
   * The org's monthly spend limit (#888): reached when month-to-date
   * spend is at or over the limit in force. Same numbers as
   * `orgSpendLimitStatus`, so Run now, the status and the scheduler
   * agree with the runner and orchestrator.
   */
  spendLimit: { reached: boolean; message?: string };
  runner: { kind: string; checkedInAgents: number };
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
      monthlySpendCapUsd: true,
      monthlySpendCapDisabledAt: true,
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
  const checkedInAgents = await tx.runnerAgent.count({
    where: { organizationId, revokedAt: null, lastSeenAt: { not: null } },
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
    runner: { kind: profile?.kind ?? 'none', checkedInAgents },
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
