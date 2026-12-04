import { isTrustedOrgId } from './trusted-orgs.js';

/**
 * Server-side limits tenants can't lift. Trusted (operator) orgs keep
 * their stored concurrency setting, where 0 still means unlimited.
 */

type Env = Record<string, string | undefined>;

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Most agent steps an untrusted org may have in flight at once
 * (`ORG_CONCURRENCY_CAP_MAX`, default 4).
 */
export function orgConcurrencyCapMax(env: Env = process.env): number {
  return positiveInt(env.ORG_CONCURRENCY_CAP_MAX, 4);
}

/**
 * The concurrency cap the orchestrator enforces. For untrusted orgs a
 * stored 0 ("no limit") or anything above the ceiling becomes the
 * ceiling; trusted orgs get what they stored (0 = unlimited).
 */
export function effectiveOrgConcurrencyCap(
  stored: number | null | undefined,
  organizationId: string,
  env: Env = process.env,
): number {
  const value = Number.isInteger(stored) && (stored as number) >= 0 ? (stored as number) : 0;
  if (isTrustedOrgId(organizationId, env)) return value;
  const max = orgConcurrencyCapMax(env);
  return value === 0 ? max : Math.min(value, max);
}

/** Most orgs one user may own (`MAX_ORGS_PER_USER`, default 5). */
export function maxOrgsPerUser(env: Env = process.env): number {
  return positiveInt(env.MAX_ORGS_PER_USER, 5);
}

/** Most orgs one user may create per hour (`ORG_CREATE_PER_HOUR`, default 3). */
export function orgCreatesPerHour(env: Env = process.env): number {
  return positiveInt(env.ORG_CREATE_PER_HOUR, 3);
}

/** Run-now requests allowed per org per minute (`RUN_NOW_PER_ORG_PER_MIN`, default 10). */
export function runNowPerOrgPerMinute(env: Env = process.env): number {
  return positiveInt(env.RUN_NOW_PER_ORG_PER_MIN, 10);
}

/** Run-now requests allowed per user per minute (`RUN_NOW_PER_USER_PER_MIN`, default 20). */
export function runNowPerUserPerMinute(env: Env = process.env): number {
  return positiveInt(env.RUN_NOW_PER_USER_PER_MIN, 20);
}
