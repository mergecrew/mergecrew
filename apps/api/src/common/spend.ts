/**
 * The one place the API sums LLM spend (#958).
 *
 * Every spend figure the UI shows (the runs list, the project overview,
 * the org's daily budget and monthly spend cap, per-run cost) comes from
 * `llm_invocations.usd_estimate`, the row the LLM client writes after
 * each model call, cache reads and writes already priced in. The
 * runner's budget gates count the same rows, so a number on screen
 * matches what a cap enforces.
 *
 * `agent_steps.total_usd_estimate` is a per-step rollup kept for the run
 * detail; it is not used for totals, because rows that never went
 * through the LLM client (seeded sample runs, for one) can carry a cost
 * there that was never spent.
 */
import type { Tx } from '@mergecrew/db';

/** The tenant-scoped Prisma client `PrismaService.withTenant` hands out. */
export type SpendTx = Pick<Tx, 'llmInvocation'>;

export interface SpendWindow {
  organizationId: string;
  /** Limit to one project. Omit for the whole org. */
  projectId?: string;
  /** Inclusive lower bound on `occurredAt`. Omit for all time. */
  since?: Date;
  /** Exclusive upper bound on `occurredAt`. */
  until?: Date;
}

export function startOfUtcDay(d: Date): Date {
  const r = new Date(d);
  r.setUTCHours(0, 0, 0, 0);
  return r;
}

export function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function toNumber(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Sum of `usd_estimate` for an org (optionally one project) in a window. */
export async function sumSpendUsd(tx: SpendTx, w: SpendWindow): Promise<number> {
  const occurredAt =
    w.since || w.until
      ? { ...(w.since ? { gte: w.since } : {}), ...(w.until ? { lt: w.until } : {}) }
      : undefined;
  const rows = await tx.llmInvocation.aggregate({
    where: {
      organizationId: w.organizationId,
      ...(w.projectId ? { projectId: w.projectId } : {}),
      ...(occurredAt ? { occurredAt } : {}),
    },
    _sum: { usdEstimate: true },
  });
  return toNumber(rows._sum.usdEstimate);
}

/** Spend per run for a set of run ids, in one grouped query. Missing runs spent $0. */
export async function spendByRunUsd(
  tx: SpendTx,
  organizationId: string,
  runIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (runIds.length === 0) return out;
  const rows = await tx.llmInvocation.groupBy({
    by: ['runId'],
    where: { organizationId, runId: { in: runIds } },
    _sum: { usdEstimate: true },
  });
  for (const r of rows) {
    if (r.runId) out.set(r.runId, toNumber(r._sum.usdEstimate));
  }
  return out;
}

/** The `_sum` fields usage breakdowns read from llm_invocations. */
export const USAGE_SUM = {
  usdEstimate: true,
  inputTokens: true,
  outputTokens: true,
  cacheReadTokens: true,
  cacheWriteTokens: true,
} as const;

/**
 * Spend plus token buckets and call counts per run, in one grouped
 * query. `_sum.usdEstimate` is the figure `spendByRunUsd` returns, so a
 * run's cost and its cache metrics come from the same rows. Runs with no
 * model calls are missing.
 */
export async function usageByRun(tx: SpendTx, organizationId: string, runIds: string[]) {
  if (runIds.length === 0) return [];
  return tx.llmInvocation.groupBy({
    by: ['runId'],
    where: { organizationId, runId: { in: runIds } },
    _sum: USAGE_SUM,
    _count: { _all: true },
  });
}
