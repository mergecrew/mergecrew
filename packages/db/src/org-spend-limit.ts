/**
 * Org monthly spend limit (#282, #888): safe by default.
 *
 * Every org has a monthly spend limit unless an admin deliberately turns
 * it off:
 *   - `monthly_spend_cap_disabled_at` non-null: no limit (`off`);
 *   - else `monthly_spend_cap_set_at` non-null: the org's own limit,
 *     `monthly_spend_cap_usd` (`custom`);
 *   - else the default limit below (`default`). A new org stores that
 *     default in `monthly_spend_cap_usd` when it is created; it is still
 *     the default, and NULL there never means unlimited.
 *
 * Month-to-date spend is the sum of `llm_invocations.usd_estimate` for
 * the org with `occurred_at` at or after 00:00 UTC on the 1st of the
 * current month. That is one row per model call, priced once at the
 * model's rates for uncached input, cache reads, cache writes and output
 * (plus server-side web search fees), so it is the same figure the
 * settings page, the runs list and the per-run cap show.
 *
 * The limit is reached when month-to-date spend >= the limit. Then:
 * - new runs don't start (Run now is refused, scheduled runs are
 *   skipped, a queued run is cancelled when it comes due);
 * - an in-flight run stops before its next model call, like the hard
 *   per-run cap, and fails with `org_spend_limit_reached`.
 *
 * The API, runner, orchestrator and cron all go through
 * `orgSpendLimitStatus` so they agree on the number.
 */
import type { Tx } from './client.js';

/** The monthly limit (USD) for an org that hasn't set its own. */
export const DEFAULT_MONTHLY_SPEND_LIMIT_USD = 100;

/** Reason prefix for runs stopped because the org reached its monthly limit. */
export const ORG_SPEND_LIMIT_REACHED = 'org_spend_limit_reached';

/** Where the effective limit comes from. */
export type SpendLimitSource = 'default' | 'custom' | 'off';

export interface OrgSpendLimitSetting {
  monthlySpendCapUsd: unknown;
  monthlySpendCapDisabledAt: Date | string | null | undefined;
  /** When an admin set the org's own limit; null = the default applies. */
  monthlySpendCapSetAt: Date | string | null | undefined;
}

/** The columns `effectiveMonthlySpendLimit` reads, for a Prisma `select`. */
export const ORG_SPEND_LIMIT_SELECT = {
  monthlySpendCapUsd: true,
  monthlySpendCapDisabledAt: true,
  monthlySpendCapSetAt: true,
} as const;

export interface OrgSpendLimitStatus {
  /** The limit in force, or null when the org turned it off. */
  limitUsd: number | null;
  source: SpendLimitSource;
  /** The org's own limit, kept while the limit is off. Null = the org uses the default. */
  customLimitUsd: number | null;
  monthToDateUsd: number;
  /** Null when there is no limit. */
  remainingUsd: number | null;
  reached: boolean;
  /** Start of the window (00:00 UTC on the 1st). */
  periodStart: Date;
  /** End of the window (00:00 UTC on the 1st of next month), when it resets. */
  periodEnd: Date;
}

export function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export function startOfNextUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** The org's own limit, or null when it uses the default (whatever is stored). */
export function customMonthlySpendLimit(
  org: OrgSpendLimitSetting | null | undefined,
): number | null {
  return org?.monthlySpendCapSetAt ? toNumber(org.monthlySpendCapUsd) : null;
}

/** The limit in force for an org's settings. */
export function effectiveMonthlySpendLimit(org: OrgSpendLimitSetting | null | undefined): {
  limitUsd: number | null;
  source: SpendLimitSource;
} {
  if (org?.monthlySpendCapDisabledAt) return { limitUsd: null, source: 'off' };
  const custom = customMonthlySpendLimit(org);
  if (custom !== null) return { limitUsd: custom, source: 'custom' };
  return { limitUsd: DEFAULT_MONTHLY_SPEND_LIMIT_USD, source: 'default' };
}

/** Combine the setting with month-to-date spend. */
export function spendLimitStatus(
  org: OrgSpendLimitSetting | null | undefined,
  monthToDateUsd: number,
  now: Date = new Date(),
): OrgSpendLimitStatus {
  const { limitUsd, source } = effectiveMonthlySpendLimit(org);
  return {
    limitUsd,
    source,
    customLimitUsd: customMonthlySpendLimit(org),
    monthToDateUsd,
    remainingUsd: limitUsd === null ? null : Math.max(0, limitUsd - monthToDateUsd),
    reached: limitUsd !== null && monthToDateUsd >= limitUsd,
    periodStart: startOfUtcMonth(now),
    periodEnd: startOfNextUtcMonth(now),
  };
}

/** Sum of `usd_estimate` for the org since 00:00 UTC on the 1st of `now`'s month. */
export async function orgMonthToDateSpendUsd(
  tx: Pick<Tx, 'llmInvocation'>,
  organizationId: string,
  now: Date = new Date(),
): Promise<number> {
  const agg = await tx.llmInvocation.aggregate({
    where: { organizationId, occurredAt: { gte: startOfUtcMonth(now) } },
    _sum: { usdEstimate: true },
  });
  return toNumber(agg._sum.usdEstimate) ?? 0;
}

/**
 * The org's monthly limit and month-to-date spend. Skips the spend sum
 * when the limit is off. Call inside `withTenant(organizationId, …)`.
 */
export async function orgSpendLimitStatus(
  tx: Pick<Tx, 'organization' | 'llmInvocation'>,
  organizationId: string,
  now: Date = new Date(),
): Promise<OrgSpendLimitStatus> {
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: ORG_SPEND_LIMIT_SELECT,
  });
  const off = effectiveMonthlySpendLimit(org).source === 'off';
  const spent = off ? 0 : await orgMonthToDateSpendUsd(tx, organizationId, now);
  return spendLimitStatus(org, spent, now);
}

function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * The product message for a reached limit, e.g. "This organization
 * reached its monthly spend limit ($100.00 spent of $100.00 this month).
 * New runs won't start until the limit resets on Jan 1 (UTC) or an
 * admin raises or turns off the limit in Settings."
 */
export function spendLimitReachedMessage(status: Pick<OrgSpendLimitStatus, 'limitUsd' | 'monthToDateUsd' | 'periodEnd'>): string {
  const resets = status.periodEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return (
    `This organization reached its monthly spend limit (${usd(status.monthToDateUsd)} spent of ` +
    `${usd(status.limitUsd ?? 0)} this month). New runs won't start until the limit resets on ` +
    `${resets} (UTC) or an admin raises or turns off the limit in Settings.`
  );
}

/** `org_spend_limit_reached: …` reason the orchestrator recognizes for an in-flight stop. */
export function spendLimitStopReason(status: Pick<OrgSpendLimitStatus, 'limitUsd' | 'monthToDateUsd'>): string {
  return (
    `${ORG_SPEND_LIMIT_REACHED}: monthly spend limit reached, ` +
    `org spent ${usd(status.monthToDateUsd)} of ${usd(status.limitUsd ?? 0)} this month`
  );
}
