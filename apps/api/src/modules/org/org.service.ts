import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  ConflictError,
  ForbiddenError,
  MergecrewError,
  NotFoundError,
  ValidationError,
  effectiveOrgConcurrencyCap,
  maxOrgsPerUser,
  normalizeSlug,
  onboardingStepLabel,
  orgConcurrencyCapMax,
  orgCreatesPerHour,
  slugProblem,
  type OnboardingStepKey,
  type OrgRole,
} from '@mergecrew/domain';
import {
  DEFAULT_MONTHLY_SPEND_LIMIT_USD,
  customMonthlySpendLimit,
  DEMO_PROJECT_SLUG,
  orgSpendLimitStatus,
  seedDemoProject,
  spendLimitReachedMessage,
  type SpendLimitSource,
} from '@mergecrew/db';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { TelemetryService } from '../../common/telemetry.service.js';
import { isTrustedOrgId } from '../../common/trusted-orgs.js';
import { orgRunReadiness } from '../../common/run-readiness.js';
import { startOfUtcDay, startOfUtcMonth, sumSpendUsd } from '../../common/spend.js';
import { rolesAbove } from '../api-key/api-key.service.js';

/**
 * Fields an org read may return to any member. Explicit allow-list so
 * envelope-encrypted columns (`slackWebhookCiphertext`) and any column
 * added later never leak through `GET /v1/orgs/:slug` or the update
 * echoes. `slackWebhookCreatedAt` stays as the "configured" signal.
 */
const ORG_DETAIL_SELECT = {
  id: true,
  slug: true,
  name: true,
  timezone: true,
  workingHoursStart: true,
  workingHoursEnd: true,
  defaultLlmProfileId: true,
  defaultGatePolicyId: true,
  dailyBudgetUsd: true,
  monthlySpendCapUsd: true,
  monthlySpendCapDisabledAt: true,
  monthlySpendCapSetAt: true,
  evalsEnabled: true,
  evalsLastRanAt: true,
  orgConcurrencyCap: true,
  complianceAuditRetention: true,
  telemetryEnabled: true,
  telemetryInstallId: true,
  runsPausedAt: true,
  runsPauseReason: true,
  runsPausedByUserId: true,
  slackWebhookCreatedAt: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
} as const;

/** Server-wide kill switch for demo projects (`MERGECREW_SEED_DEMO_PROJECT=0`). */
function demoProjectsEnabled(): boolean {
  return process.env.MERGECREW_SEED_DEMO_PROJECT !== '0';
}

/**
 * Where the signed-in root should send a user (#955). `reason` says which
 * rule picked it: the last org/project they opened, the org with the most
 * recent real run, or their oldest membership. `orgSlug` is null when the
 * user belongs to no org.
 */
export interface LandingTarget {
  orgSlug: string | null;
  projectSlug: string | null;
  reason: 'last_visit' | 'recent_activity' | 'first_org' | 'no_orgs';
}

export interface OnboardingStep {
  key: OnboardingStepKey;
  label: string;
  status: 'complete' | 'pending';
  actionUrl: string;
  /** Why a configured-but-pending step isn't done yet (LLM, runner). */
  blocker?: { code: string; message: string } | null;
}

export interface OnboardingState {
  steps: OnboardingStep[];
  complete: boolean;
  /** The project the project steps evaluate and the wizard edits (oldest non-demo). */
  project: { slug: string; name: string } | null;
}

function orgSlugTaken(slug: string): ConflictError {
  return new ConflictError(`The organization slug "${slug}" is already taken. Pick another slug.`, {
    field: 'slug',
    slug,
  });
}

/** Prisma's unique-constraint violation. */
function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'P2002';
}

@Injectable()
export class OrgService {
  private readonly logger = new Logger(OrgService.name);

  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private telemetry: TelemetryService,
  ) {}

  async listForUser(userId: string) {
    const ms = await this.prisma.withSystem((tx) =>
      tx.membership.findMany({
        where: { userId },
        include: { organization: true },
        // Stable order (oldest membership first) instead of whatever order
        // Postgres happens to return.
        orderBy: { createdAt: 'asc' },
      }),
    );
    return ms
      .filter((m) => m.organization.deletedAt === null)
      .map((m) => ({
        id: m.organization.id,
        slug: m.organization.slug,
        name: m.organization.name,
        role: m.role,
      }));
  }

  async create(
    userId: string,
    name: string,
    slug: string,
    opts: { includeDemo?: boolean } = {},
  ) {
    await this.assertCanCreateOrg(userId);
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!trimmedName) throw new ValidationError('Enter an organization name.', { field: 'name' });
    const slugged = normalizeSlug(typeof slug === 'string' ? slug : '');
    const problem = slugProblem('org', slugged);
    if (problem) throw new ValidationError(problem, { field: 'slug', slug: slugged });
    const existing = await this.prisma.withSystem((tx) =>
      tx.organization.findUnique({ where: { slug: slugged }, select: { id: true } }),
    );
    if (existing) throw orgSlugTaken(slugged);
    // Safe by default (#888): a new org starts with the default monthly
    // spend limit stored on the row, so Settings shows it from day one
    // and every project in the org is covered. `monthlySpendCapSetAt`
    // stays null, so it is reported as the default, not a custom limit.
    // Admins can raise, lower or deliberately turn it off.
    let org;
    try {
      org = await this.prisma.withSystem((tx) =>
        tx.organization.create({
          data: { name: trimmedName, slug: slugged, monthlySpendCapUsd: DEFAULT_MONTHLY_SPEND_LIMIT_USD },
        }),
      );
    } catch (err) {
      // Lost a race with another create for the same slug.
      if (isUniqueViolation(err)) throw orgSlugTaken(slugged);
      throw err;
    }
    await this.prisma.withSystem((tx) =>
      tx.membership.create({ data: { organizationId: org.id, userId, role: 'owner' } }),
    );
    // V2.af: every new org gets a `runner_profile` row. Trust is keyed
    // on the org UUID (MERGECREW_TRUSTED_ORG_IDS / MERGECREW_OWNER_ORG_ID),
    // which a brand-new org can't match unless the operator pre-listed
    // it, so in practice new orgs land in `none` and must BYO via the
    // runner-agent (ADR-0008). The slug is never consulted.
    await this.prisma.withSystem((tx) =>
      tx.runnerProfile.create({
        data: {
          organizationId: org.id,
          kind: isTrustedOrgId(org.id) ? 'instance_builtin' : 'none',
        },
      }),
    );
    // Seed the per-org read-only `demo-saas` project (#437) only when the
    // creator asked for it (#955): a demo in every org got repetitive.
    // It can be added later from the empty state (`addDemoProject`).
    // `MERGECREW_SEED_DEMO_PROJECT=0` still turns demos off entirely.
    // Failure is swallowed — the org create should not fail if the seed
    // throws.
    if (opts.includeDemo === true && demoProjectsEnabled()) {
      try {
        await this.prisma.withSystem((tx) => seedDemoProject(tx, org.id));
      } catch (err) {
        this.logger.warn(
          `failed to seed demo-saas for org ${org.slug}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // No-op unless this org later opts in to telemetry (#253). The
    // emit is fire-and-forget so a misconfigured transport can't
    // affect the create return path.
    void this.telemetry.emit(org.id, 'org.created', {});
    return { id: org.id, slug: org.slug, name: org.name, role: 'owner' as const };
  }

  /**
   * Per-user limits on org creation: at most `maxOrgsPerUser()` owned
   * orgs (403 ORG_LIMIT_REACHED) and `orgCreatesPerHour()` new ones per
   * hour (429 RATE_LIMITED). Ownership is counted, so being invited into
   * other orgs doesn't use up the allowance.
   */
  private async assertCanCreateOrg(userId: string): Promise<void> {
    const max = maxOrgsPerUser();
    const owned = await this.prisma.withSystem((tx) =>
      tx.membership.count({
        where: { userId, role: 'owner', organization: { deletedAt: null } },
      }),
    );
    if (owned >= max) {
      throw new MergecrewError(
        'ORG_LIMIT_REACHED',
        `You already own ${owned} organizations, the most allowed per account (${max}).`,
        { max },
        403,
      );
    }
    const perHour = orgCreatesPerHour();
    const since = new Date(Date.now() - 60 * 60_000);
    const recent = await this.prisma.withSystem((tx) =>
      tx.membership.count({ where: { userId, role: 'owner', createdAt: { gt: since } } }),
    );
    if (recent >= perHour) {
      throw new MergecrewError(
        'RATE_LIMITED',
        `Too many new organizations in the last hour (limit ${perHour}). Try again later.`,
        { retryAfterMs: 60 * 60_000 },
        429,
      );
    }
  }

  /**
   * Remember that the caller just opened a page in the current org
   * (#955). With a `projectSlug` the project is remembered too; an
   * org-level page keeps the previously remembered project so landing
   * still goes back to it. Unknown / deleted project slugs are ignored
   * (the org visit still counts).
   */
  async recordVisit(projectSlug: string | null): Promise<void> {
    const t = this.tenant.require();
    let projectId: string | null = null;
    if (projectSlug) {
      const p = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.project.findFirst({
          where: { organizationId: t.organizationId, slug: projectSlug, deletedAt: null },
          select: { id: true },
        }),
      );
      projectId = p?.id ?? null;
    }
    await this.prisma.withSystem((tx) =>
      tx.membership.updateMany({
        where: { organizationId: t.organizationId, userId: t.userId },
        data: {
          lastVisitedAt: new Date(),
          ...(projectId ? { lastVisitedProjectId: projectId } : {}),
        },
      }),
    );
  }

  /**
   * Pick where the signed-in root sends `userId` (#955). Only orgs the
   * user is still a member of (and that aren't deleted) are considered:
   *   1. the most recently visited org, plus its last project when that
   *      project is still live;
   *   2. else the org + project with the most recent non-demo run;
   *   3. else the oldest membership's org.
   */
  async landingFor(userId: string): Promise<LandingTarget> {
    const ms = await this.prisma.withSystem((tx) =>
      tx.membership.findMany({
        where: { userId, organization: { deletedAt: null } },
        select: {
          organizationId: true,
          createdAt: true,
          lastVisitedAt: true,
          lastVisitedProjectId: true,
          organization: { select: { slug: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
    if (ms.length === 0) return { orgSlug: null, projectSlug: null, reason: 'no_orgs' };

    const visited = ms
      .filter((m) => m.lastVisitedAt !== null)
      .sort((a, b) => b.lastVisitedAt!.getTime() - a.lastVisitedAt!.getTime())[0];
    if (visited) {
      let projectSlug: string | null = null;
      if (visited.lastVisitedProjectId) {
        const p = await this.prisma.withSystem((tx) =>
          tx.project.findFirst({
            where: {
              id: visited.lastVisitedProjectId!,
              organizationId: visited.organizationId,
              deletedAt: null,
              archivedAt: null,
            },
            select: { slug: true },
          }),
        );
        projectSlug = p?.slug ?? null;
      }
      return { orgSlug: visited.organization.slug, projectSlug, reason: 'last_visit' };
    }

    const slugByOrg = new Map(ms.map((m) => [m.organizationId, m.organization.slug]));
    const run = await this.prisma.withSystem((tx) =>
      tx.dailyRun.findFirst({
        where: {
          organizationId: { in: [...slugByOrg.keys()] },
          project: { deletedAt: null, archivedAt: null, demo: false },
        },
        orderBy: { scheduledAt: 'desc' },
        select: { organizationId: true, project: { select: { slug: true } } },
      }),
    );
    const runOrgSlug = run ? slugByOrg.get(run.organizationId) : undefined;
    if (run && runOrgSlug) {
      return { orgSlug: runOrgSlug, projectSlug: run.project.slug, reason: 'recent_activity' };
    }

    return { orgSlug: ms[0]!.organization.slug, projectSlug: null, reason: 'first_org' };
  }

  /**
   * Add the read-only demo project to the current org on request (#955).
   * Idempotent: an existing demo is kept, a previously deleted one comes
   * back. Refuses when a real project already uses the demo slug, so the
   * seed never writes sample runs into someone's project.
   */
  async addDemoProject(): Promise<{ slug: string }> {
    const t = this.tenant.require();
    if (!demoProjectsEnabled()) {
      throw new ValidationError('Demo projects are turned off on this server.');
    }
    const existing = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({
        where: { organizationId: t.organizationId, slug: DEMO_PROJECT_SLUG },
        select: { id: true, demo: true, deletedAt: true },
      }),
    );
    if (existing && !existing.demo) {
      throw new ValidationError(
        `This org already has a project called "${DEMO_PROJECT_SLUG}", so the demo can't be added.`,
      );
    }
    if (existing?.deletedAt) {
      await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.project.update({ where: { id: existing.id }, data: { deletedAt: null } }),
      );
    }
    await this.prisma.withSystem((tx) => seedDemoProject(tx, t.organizationId));
    return { slug: DEMO_PROJECT_SLUG };
  }

  /**
   * Remove the org's demo project(s) (#955). Soft delete, same as other
   * projects, and scoped to `demo = true` rows only, so a real project
   * can never be removed through this path.
   */
  async deleteDemoProject(): Promise<{ deleted: number }> {
    const t = this.tenant.require();
    const r = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.updateMany({
        where: { organizationId: t.organizationId, demo: true, deletedAt: null },
        data: { deletedAt: new Date() },
      }),
    );
    if (r.count === 0) throw new NotFoundError('This org has no demo project.');
    return { deleted: r.count };
  }

  async detail() {
    const t = this.tenant.require();
    const org = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: t.organizationId }, select: ORG_DETAIL_SELECT }),
    );
    if (!org) throw new NotFoundError();
    return org;
  }

  /**
   * Whether runs can start org-wide (pause, runner profile and check-in,
   * LLM provider), with every blocker. The org dashboard's Status tile;
   * project-level readiness rides on the project detail.
   */
  async runReadiness() {
    const t = this.tenant.require();
    const readiness = await orgRunReadiness(this.prisma, t.organizationId);
    if (!readiness) throw new NotFoundError();
    return readiness;
  }

  /**
   * Sum of `usd_estimate` for the current org's LLM invocations since
   * UTC midnight today. Used to enforce `dailyBudgetUsd`.
   */
  async todaysSpendUsd(): Promise<number> {
    const t = this.tenant.require();
    const since = startOfUtcDay(new Date());
    return this.prisma.withTenant(t.organizationId, (tx) =>
      sumSpendUsd(tx, { organizationId: t.organizationId, since }),
    );
  }

  /**
   * Rename the org or change its slug. Both fields are optional; pass
   * only what changed. Slug must be lowercase a-z0-9-, 2–48 chars, and
   * unique across all orgs (it's already a Postgres unique key but we
   * surface the conflict as a friendly ValidationError).
   *
   * Cascade: nothing else references org by slug — projects, runs,
   * changesets, etc. all key on the org's UUID — so a slug change is
   * safe DB-wise. Callers (BFF) need to redirect the user to the new
   * URL after the response.
   */
  async update(patch: { name?: string; slug?: string }) {
    const t = this.tenant.require();
    const data: { name?: string; slug?: string } = {};

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new ValidationError('name cannot be empty');
      if (trimmed.length > 80) throw new ValidationError('name is too long (max 80 chars)');
      data.name = trimmed;
    }

    if (patch.slug !== undefined) {
      const next = patch.slug.trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(next)) {
        throw new ValidationError(
          'slug must be 2–48 chars, lowercase a-z0-9, with hyphens between (no leading/trailing hyphen)',
        );
      }
      // Unique-check up front so the error code is clear; the DB unique
      // index is the actual enforcement.
      const conflict = await this.prisma.withSystem((tx) =>
        tx.organization.findFirst({
          where: { slug: next, NOT: { id: t.organizationId } },
          select: { id: true },
        }),
      );
      if (conflict) throw new ValidationError(`slug "${next}" is taken`);
      data.slug = next;
    }

    if (Object.keys(data).length === 0) {
      // No-op patch — return the current row rather than hit the DB for
      // an empty update.
      return this.detail();
    }

    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({ where: { id: t.organizationId }, data, select: ORG_DETAIL_SELECT }),
    );
  }

  async updateBudget(dailyBudgetUsd: number | null) {
    const t = this.tenant.require();
    if (dailyBudgetUsd !== null && (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd < 0)) {
      throw new ValidationError('dailyBudgetUsd must be null or a non-negative number');
    }
    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({
        where: { id: t.organizationId },
        data: { dailyBudgetUsd: dailyBudgetUsd as any },
        select: ORG_DETAIL_SELECT,
      }),
    );
  }

  /**
   * Sum of `usd_estimate` for the current org's LLM invocations since
   * UTC midnight on the 1st of the current month. Used to enforce
   * `monthlySpendCapUsd` (#282).
   */
  async monthToDateSpendUsd(): Promise<number> {
    const t = this.tenant.require();
    const since = startOfUtcMonth(new Date());
    return this.prisma.withTenant(t.organizationId, (tx) =>
      sumSpendUsd(tx, { organizationId: t.organizationId, since }),
    );
  }

  /**
   * Trailing 7-day average daily spend (#283). Sums LlmInvocation cost
   * over the prior `days` days (excluding today, which is partial) and
   * divides. Returns 0 when there's no history yet.
   */
  async trailingDailyAvgUsd(days = 7): Promise<number> {
    const t = this.tenant.require();
    const now = new Date();
    const startOfToday = startOfUtcDay(now);
    const windowStart = new Date(startOfToday.getTime() - days * 24 * 3600_000);
    const sum = await this.prisma.withTenant(t.organizationId, (tx) =>
      sumSpendUsd(tx, {
        organizationId: t.organizationId,
        since: windowStart,
        until: startOfToday,
      }),
    );
    return sum / days;
  }

  /**
   * The org's monthly spend limit (#282, #888) with month-to-date spend
   * and the trailing 7-day forecast (#283). The settings card renders
   * the projection inline; the dashboards show a banner when the limit
   * is reached or projected to be.
   *
   * `monthlySpendCapUsd` means what it means in the PATCH body: the
   * org's own limit, or null when the org uses the default. `unlimited`
   * is the separate off switch. `limitUsd` is the limit in force (the
   * org's own, the default ($100), or null when off) and `limitSource`
   * says which. Month-to-date is the same sum the runner enforces
   * (`orgSpendLimitStatus` in @mergecrew/db).
   *
   * `daysToCapExceedance` is the projected day-of-month the limit would
   * be hit at the current pace. Null when there's no limit or it isn't
   * projected to be hit this month.
   */
  async getSpendCap(): Promise<{
    monthlySpendCapUsd: number | null;
    unlimited: boolean;
    limitUsd: number | null;
    limitSource: SpendLimitSource;
    defaultMonthlySpendCapUsd: number;
    monthToDateUsd: number;
    remainingUsd: number | null;
    exceeded: boolean;
    message: string | null;
    periodStart: string;
    resetsAt: string;
    trailing7DayAvgUsd: number;
    projectedMonthEndUsd: number;
    daysToCapExceedance: number | null;
    projectionExceedsCap: boolean;
  }> {
    const t = this.tenant.require();
    const now = new Date();
    const [status, trailing7DayAvgUsd] = await Promise.all([
      this.prisma.withTenant(t.organizationId, (tx) => orgSpendLimitStatus(tx, t.organizationId, now)),
      this.trailingDailyAvgUsd(7),
    ]);
    // With the limit off the status skips the spend sum; the card still
    // shows month-to-date.
    const monthToDateUsd = status.source === 'off' ? await this.monthToDateSpendUsd() : status.monthToDateUsd;
    const cap = status.limitUsd;
    const daysInMonth = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0),
    ).getUTCDate();
    const today = now.getUTCDate();
    const daysRemaining = Math.max(0, daysInMonth - today);
    const projectedMonthEndUsd = monthToDateUsd + trailing7DayAvgUsd * daysRemaining;
    let daysToCapExceedance: number | null = null;
    let projectionExceedsCap = false;
    if (cap !== null && trailing7DayAvgUsd > 0 && projectedMonthEndUsd > cap) {
      projectionExceedsCap = true;
      const usdToCap = Math.max(0, cap - monthToDateUsd);
      const daysToHit = Math.ceil(usdToCap / trailing7DayAvgUsd);
      daysToCapExceedance = Math.min(daysInMonth, today + daysToHit);
    }
    return {
      monthlySpendCapUsd: status.customLimitUsd,
      unlimited: status.source === 'off',
      limitUsd: cap,
      limitSource: status.source,
      defaultMonthlySpendCapUsd: DEFAULT_MONTHLY_SPEND_LIMIT_USD,
      monthToDateUsd,
      remainingUsd: status.remainingUsd,
      exceeded: status.reached,
      message: status.reached ? spendLimitReachedMessage(status) : null,
      periodStart: status.periodStart.toISOString(),
      resetsAt: status.periodEnd.toISOString(),
      trailing7DayAvgUsd,
      projectedMonthEndUsd,
      daysToCapExceedance,
      projectionExceedsCap,
    };
  }

  /**
   * Nightly eval cron opt-in (#303). Off by default; toggling on
   * doesn't trigger an immediate run — worker-cron picks the org up
   * on its next daily tick. lastRanAt is read-only via this surface
   * (worker-cron owns the bump).
   */
  async getEvalsSettings(): Promise<{ enabled: boolean; lastRanAt: string | null }> {
    const t = this.tenant.require();
    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.findUnique({
        where: { id: t.organizationId },
        select: { evalsEnabled: true, evalsLastRanAt: true },
      }),
    );
    return {
      enabled: row?.evalsEnabled ?? false,
      lastRanAt: row?.evalsLastRanAt ? row.evalsLastRanAt.toISOString() : null,
    };
  }

  async updateEvalsSettings(enabled: boolean): Promise<{ enabled: boolean; lastRanAt: string | null }> {
    const t = this.tenant.require();
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({
        where: { id: t.organizationId },
        data: { evalsEnabled: enabled },
      }),
    );
    return this.getEvalsSettings();
  }

  /**
   * Change the org's monthly spend limit (#888). Admin-only (controller).
   *
   * - `{ monthlySpendCapUsd: 250 }`: the org's own limit; turns the limit
   *   back on if it was off.
   * - `{ monthlySpendCapUsd: null }`: back to the default ($100), stored
   *   on the row like a new org's and reported as the default.
   * - `{ unlimited: true }`: no monthly limit. The only way to turn it
   *   off, so it is always a deliberate choice; the stored custom limit
   *   is kept for when it's turned back on.
   * - `{ unlimited: false }`: turn it back on (custom limit if one is
   *   stored, else the default).
   */
  async updateSpendCap(patch: { monthlySpendCapUsd?: number | null; unlimited?: boolean }) {
    const t = this.tenant.require();
    const { monthlySpendCapUsd, unlimited } = patch ?? {};
    if (unlimited !== undefined && typeof unlimited !== 'boolean') {
      throw new ValidationError('unlimited must be true or false');
    }
    if (
      monthlySpendCapUsd !== undefined &&
      monthlySpendCapUsd !== null &&
      (typeof monthlySpendCapUsd !== 'number' || !Number.isFinite(monthlySpendCapUsd) || monthlySpendCapUsd < 0)
    ) {
      throw new ValidationError('monthlySpendCapUsd must be null (the default limit) or a non-negative number');
    }
    if (monthlySpendCapUsd !== undefined && monthlySpendCapUsd !== null && monthlySpendCapUsd > 99_999_999) {
      throw new ValidationError('monthlySpendCapUsd is too large');
    }
    if (unlimited === true && monthlySpendCapUsd !== undefined && monthlySpendCapUsd !== null) {
      throw new ValidationError('send either a limit or unlimited: true, not both');
    }
    if (unlimited === undefined && monthlySpendCapUsd === undefined) {
      throw new ValidationError('send monthlySpendCapUsd (a number, or null for the default) or unlimited');
    }
    const data: {
      monthlySpendCapUsd?: any;
      monthlySpendCapDisabledAt?: Date | null;
      monthlySpendCapSetAt?: Date | null;
    } = {};
    if (monthlySpendCapUsd === null) {
      data.monthlySpendCapUsd = DEFAULT_MONTHLY_SPEND_LIMIT_USD;
      data.monthlySpendCapSetAt = null;
    } else if (monthlySpendCapUsd !== undefined) {
      data.monthlySpendCapUsd = monthlySpendCapUsd;
      data.monthlySpendCapSetAt = new Date();
    }
    if (unlimited === true) data.monthlySpendCapDisabledAt = new Date();
    // Setting a limit (or the default) turns the limit back on.
    else if (unlimited === false || monthlySpendCapUsd !== undefined) data.monthlySpendCapDisabledAt = null;
    return this.prisma.withTenant(t.organizationId, async (tx) => {
      const updated = await tx.organization.update({
        where: { id: t.organizationId },
        data,
        select: ORG_DETAIL_SELECT,
      });
      await tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: updated.monthlySpendCapDisabledAt ? 'org.spend_limit.disabled' : 'org.spend_limit.updated',
          target: { organizationId: t.organizationId },
          metadata: {
            // Same meaning as the API: null = the default limit.
            monthlySpendCapUsd: customMonthlySpendLimit(updated),
            unlimited: Boolean(updated.monthlySpendCapDisabledAt),
          },
        },
      });
      return updated;
    });
  }

  /**
   * Anonymous-usage telemetry opt-in (#253). Toggling on lazily
   * generates the per-install random UUID stored in
   * `telemetry_install_id`; toggling off leaves the id intact so a
   * later re-opt-in stays under the same id (lets the receiver
   * de-duplicate flap without us recording anything else).
   */
  async getTelemetrySettings(): Promise<{ enabled: boolean; installId: string | null }> {
    const t = this.tenant.require();
    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.findUnique({
        where: { id: t.organizationId },
        select: { telemetryEnabled: true, telemetryInstallId: true },
      }),
    );
    return {
      enabled: row?.telemetryEnabled ?? false,
      installId: row?.telemetryInstallId ?? null,
    };
  }

  async updateTelemetry(enabled: boolean): Promise<{ enabled: boolean; installId: string | null }> {
    const t = this.tenant.require();
    const current = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.findUnique({
        where: { id: t.organizationId },
        select: { telemetryInstallId: true },
      }),
    );
    const installId = enabled && !current?.telemetryInstallId ? randomUUID() : current?.telemetryInstallId ?? null;
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({
        where: { id: t.organizationId },
        data: { telemetryEnabled: enabled, telemetryInstallId: installId },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: enabled ? 'org.telemetry.enabled' : 'org.telemetry.disabled',
          target: { organizationId: t.organizationId },
          metadata: {},
        },
      }),
    );
    return { enabled, installId };
  }

  /**
   * The org's stored concurrency cap, what the orchestrator enforces,
   * and the ceiling for this org (null when the org is trusted and has
   * none). For untrusted orgs 0 means "the ceiling", never unlimited.
   */
  async getConcurrencyCap() {
    const t = this.tenant.require();
    const org = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.findUnique({
        where: { id: t.organizationId },
        select: { orgConcurrencyCap: true },
      }),
    );
    if (!org) throw new NotFoundError();
    const trusted = isTrustedOrgId(t.organizationId);
    return {
      orgConcurrencyCap: org.orgConcurrencyCap,
      effectiveCap: effectiveOrgConcurrencyCap(org.orgConcurrencyCap, t.organizationId),
      maxCap: trusted ? null : orgConcurrencyCapMax(),
    };
  }

  async updateConcurrencyCap(orgConcurrencyCap: number) {
    const t = this.tenant.require();
    if (!Number.isInteger(orgConcurrencyCap) || orgConcurrencyCap < 0) {
      throw new ValidationError(
        'orgConcurrencyCap must be a non-negative integer (0 = the deployment limit)',
      );
    }
    if (!isTrustedOrgId(t.organizationId)) {
      const max = orgConcurrencyCapMax();
      if (orgConcurrencyCap > max) {
        throw new ValidationError(
          `orgConcurrencyCap can be at most ${max} on this deployment (0 uses ${max})`,
          { max },
        );
      }
    }
    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({
        where: { id: t.organizationId },
        data: { orgConcurrencyCap },
        select: ORG_DETAIL_SELECT,
      }),
    );
  }

  /**
   * Operator kill switch (#625) — org scope. Sets `runsPausedAt` on the
   * organization row; the cron tick, RunService.runNow, and
   * orchestrator.handleRunDue all check this in addition to the
   * per-project field, with org-scope winning. In-flight runs continue;
   * cancel them on the run-detail page if needed. No per-project
   * eventlog emit — would be N writes for a single operator action —
   * the audit log entry is the source of truth.
   */
  async pauseRuns(reason: string | null) {
    const t = this.tenant.require();
    const trimmed = reason?.trim() || null;
    if (trimmed && trimmed.length > 500) {
      throw new ValidationError('reason must be ≤ 500 chars');
    }
    const now = new Date();
    const updated = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({
        where: { id: t.organizationId },
        data: {
          runsPausedAt: now,
          runsPauseReason: trimmed,
          runsPausedByUserId: t.userId,
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'org.runs.paused',
          target: { organizationId: t.organizationId },
          metadata: { reason: trimmed },
        },
      }),
    );
    return {
      runsPausedAt: updated.runsPausedAt,
      runsPauseReason: updated.runsPauseReason,
      runsPausedByUserId: updated.runsPausedByUserId,
    };
  }

  async resumeRuns() {
    const t = this.tenant.require();
    const current = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.findUnique({
        where: { id: t.organizationId },
        select: { runsPausedAt: true, runsPauseReason: true },
      }),
    );
    if (!current?.runsPausedAt) {
      return { runsPausedAt: null, runsPauseReason: null, runsPausedByUserId: null };
    }
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.organization.update({
        where: { id: t.organizationId },
        data: {
          runsPausedAt: null,
          runsPauseReason: null,
          runsPausedByUserId: null,
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'org.runs.resumed',
          target: { organizationId: t.organizationId },
          metadata: { previousReason: current.runsPauseReason ?? null },
        },
      }),
    );
    return { runsPausedAt: null, runsPauseReason: null, runsPausedByUserId: null };
  }

  async listMembers() {
    const t = this.tenant.require();
    const rows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.membership.findMany({
        where: { organizationId: t.organizationId },
        include: { user: true },
        orderBy: { createdAt: 'asc' },
      }),
    );
    return rows.map((r) => ({
      id: r.id,
      role: r.role,
      createdAt: r.createdAt,
      user: { id: r.user.id, email: r.user.email, name: r.user.name },
    }));
  }

  // Inviting by email lives in InvitationService (pending invitations the
  // invitee accepts); see modules/invitation.

  async updateMemberRole(membershipId: string, role: 'owner' | 'admin' | 'operator' | 'viewer') {
    const t = this.tenant.require();
    const m = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.membership.findFirst({
        where: { id: membershipId, organizationId: t.organizationId },
      }),
    );
    if (!m) throw new NotFoundError('membership not found');
    // Owner protection: only owners may grant `owner` (including to
    // themselves) or change an existing owner's membership.
    if ((m.role === 'owner' || role === 'owner') && t.role !== 'owner') {
      throw new ForbiddenError('only owners can grant or modify owner memberships');
    }
    // Demoting the last owner would orphan the org. Block it.
    if (m.role === 'owner' && role !== 'owner') {
      const owners = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.membership.count({
          where: { organizationId: t.organizationId, role: 'owner' },
        }),
      );
      if (owners <= 1) {
        throw new ValidationError(
          'Cannot demote the last owner. Promote another member to owner first.',
        );
      }
    }
    const updated = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.membership.update({
        where: { id: membershipId, organizationId: t.organizationId },
        data: { role },
      }),
    );
    // Keys the member minted above their new role are no longer backed by
    // a sufficiently privileged creator; API-key auth already rejects
    // them, revoke explicitly so the key list reflects it.
    await this.revokeApiKeysCreatedBy(t.organizationId, m.userId, rolesAbove(role));
    return { id: updated.id, role: updated.role };
  }

  private async revokeApiKeysCreatedBy(organizationId: string, userId: string, roles?: OrgRole[]) {
    if (roles && roles.length === 0) return;
    await this.prisma.withTenant(organizationId, (tx) =>
      tx.apiKey.updateMany({
        where: {
          organizationId,
          createdByUserId: userId,
          revokedAt: null,
          ...(roles ? { role: { in: roles } } : {}),
        },
        data: { revokedAt: new Date() },
      }),
    );
  }

  async removeMember(membershipId: string) {
    const t = this.tenant.require();
    const m = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.membership.findFirst({
        where: { id: membershipId, organizationId: t.organizationId },
      }),
    );
    if (!m) throw new NotFoundError('membership not found');
    if (m.role === 'owner' && t.role !== 'owner') {
      throw new ForbiddenError('only owners can remove owner memberships');
    }
    if (m.role === 'owner') {
      const owners = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.membership.count({
          where: { organizationId: t.organizationId, role: 'owner' },
        }),
      );
      if (owners <= 1) {
        throw new ValidationError(
          'Cannot remove the last owner. Transfer ownership to another member first.',
        );
      }
    }
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.membership.delete({ where: { id: membershipId, organizationId: t.organizationId } }),
    );
    // Keys act on behalf of their creator; a removed member's keys die
    // with the membership (API-key auth also re-checks the creator).
    await this.revokeApiKeysCreatedBy(t.organizationId, m.userId);
    return { ok: true };
  }

  /**
   * CSV dump variant of listAuditLog. Pulled out instead of branching
   * the existing method so the in-memory shape stays uniform for the
   * UI list (which expects the enriched `actor` field) while the
   * export path can stream straight to text without the actor lookup
   * cost when the dataset is large.
   *
   * Includes up to 10k rows — a hard ceiling that's still well above
   * what any real org will accumulate in a year, but small enough that
   * we don't have to think about pagination + streaming yet.
   */
  async exportAuditLogCsv(opts: { projectId?: string | null }): Promise<string> {
    const t = this.tenant.require();
    const where: { organizationId: string; target?: { path: string[]; equals: string } } = {
      organizationId: t.organizationId,
    };
    if (opts.projectId) {
      where.target = { path: ['projectId'], equals: opts.projectId };
    }
    const entries = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.findMany({
        where,
        orderBy: { occurredAt: 'desc' },
        take: 10_000,
      }),
    );
    const actorIds = Array.from(
      new Set(entries.map((e) => e.actorUserId).filter((id): id is string => !!id)),
    );
    const users = actorIds.length
      ? await this.prisma.withSystem((tx) =>
          tx.user.findMany({
            where: { id: { in: actorIds } },
            select: { id: true, email: true },
          }),
        )
      : [];
    const byId = new Map(users.map((u) => [u.id, u.email] as const));

    const escape = (v: unknown): string => {
      // RFC 4180: wrap any field containing ", , \n, or \r in quotes;
      // escape internal quotes by doubling.
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      'occurred_at,action,actor_email,target_json',
      ...entries.map((e) => {
        const occurred = e.occurredAt.toISOString();
        const actor = e.actorUserId ? (byId.get(e.actorUserId) ?? '') : '';
        const target = JSON.stringify(e.target ?? {});
        return [escape(occurred), escape(e.action), escape(actor), escape(target)].join(',');
      }),
    ];
    return lines.join('\n') + '\n';
  }

  async listAuditLog(opts: { limit?: number; projectId?: string | null }) {
    const t = this.tenant.require();
    const where: { organizationId: string; target?: { path: string[]; equals: string } } = {
      organizationId: t.organizationId,
    };
    if (opts.projectId) {
      // AuditLogEntry.target is a free-form JSON column; Prisma JSON
      // filter walks the `target -> projectId` path.
      where.target = { path: ['projectId'], equals: opts.projectId };
    }
    const entries = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.findMany({
        where,
        orderBy: { occurredAt: 'desc' },
        take: opts.limit ?? 100,
      }),
    );
    // Resolve actor emails in a second query. AuditLogEntry doesn't
    // carry a User relation in the schema (actorUserId is a plain
    // uuid), so the response is enriched here.
    const actorIds = Array.from(
      new Set(entries.map((e) => e.actorUserId).filter((id): id is string => !!id)),
    );
    const users = actorIds.length
      ? await this.prisma.withSystem((tx) =>
          tx.user.findMany({
            where: { id: { in: actorIds } },
            select: { id: true, email: true, name: true },
          }),
        )
      : [];
    const byId = new Map(users.map((u) => [u.id, u] as const));
    return entries.map((e) => ({
      ...e,
      actor: e.actorUserId ? (byId.get(e.actorUserId) ?? null) : null,
    }));
  }

  /**
   * Onboarding checklist (#382, V2.ah). Computes the next-action state
   * for the org by inspecting existing DB rows — no separate progress
   * tracker that could drift from reality. Demo projects (`demo=true`,
   * #437) are filtered out so the seeded read-only `demo-saas` project
   * doesn't mark per-project steps complete.
   *
   * Steps:
   *   - llm_provider:       a provider exists and run readiness has no
   *                         LLM blocker (a usable key, a routable model)
   *   - runner_profile:     run readiness has no runner blocker (a
   *                         self-hosted runner has checked in, or the
   *                         built-in runner is allowed)
   *   - first_project:      any non-demo Project on the org
   *   - connected_repo:     the first non-demo project has a ConnectedRepo
   *   - deploy_target:      that same project has a dev DeployTarget
   *   - promotion_strategy: that same project has a PromotionStrategy
   *                         row (kind = deferred counts as complete)
   *
   * Note: the lifecycle template step was dropped — project creation
   * auto-applies the `roster` template (#480), so the step was just dead
   * checked chrome. Users who want to customize do so from Settings →
   * Lifecycle where the template switcher lives.
   */
  async onboarding(orgSlug: string): Promise<OnboardingState> {
    const t = this.tenant.require();
    const data = await this.prisma.withTenant(t.organizationId, async (tx) => {
      const llm = await tx.llmProvider.count({ where: { organizationId: t.organizationId } });
      // Order projects by createdAt asc, then pick the first non-demo.
      // The seeded demo (#437) ships either pre-wired (MERGECREW_DEMO_MODE)
      // or read-only (per-org createOrg seed); leaving it in would mark
      // steps complete and hide the wizard. The wizard edits this same
      // project: it's returned as `project` (#872).
      const projects = await tx.project.findMany({
        where: { organizationId: t.organizationId, deletedAt: null, demo: false },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          slug: true,
          name: true,
          connectedRepo: { select: { id: true } },
          deployTargets: { select: { kind: true }, where: { kind: 'dev' } },
          promotionStrategy: { select: { kind: true } },
        },
        take: 1,
      });
      return { llm, project: projects[0] ?? null };
    });
    // The LLM and runner steps complete only when runs could actually use
    // them (#871): the same readiness check Run now and the scheduler use.
    // A provider without a usable key or a routable model, a runner
    // profile that isn't set, or a self-hosted runner that has never
    // checked in all keep their step pending, with the reason.
    const readiness = await orgRunReadiness(this.prisma, t.organizationId);
    const firstBlocker = (area: string) => readiness?.blockers.find((b) => b.area === area) ?? null;
    const llmBlocker = firstBlocker('llm');
    const runnerBlocker = firstBlocker('runner');
    const hasProvider = data.llm > 0;
    const blockerOf = (b: { code: string; message: string } | null) =>
      b ? { code: b.code, message: b.message } : null;

    const projectPath = data.project ? `/orgs/${orgSlug}/projects/${data.project.slug}` : null;
    // Every step's destination is a page outside the wizard. Tag each
    // link with `returnTo` so that page can send the operator back to
    // the wizard (or at least offer a "Continue setup" button) once the
    // step is saved, instead of stranding them in settings. The
    // web side validates the value is a path inside this org before
    // following it.
    const returnTo = `returnTo=${encodeURIComponent(`/orgs/${orgSlug}/onboarding`)}`;
    const projectSettingsUrl = projectPath
      ? `${projectPath}/settings?${returnTo}`
      : `/orgs/${orgSlug}/projects/new?${returnTo}`;
    const steps = [
      {
        key: 'llm_provider' as const,
        label: onboardingStepLabel('llm_provider'),
        status: hasProvider && !llmBlocker ? ('complete' as const) : ('pending' as const),
        blocker: hasProvider ? blockerOf(llmBlocker) : null,
        actionUrl: `/orgs/${orgSlug}/settings?${returnTo}#llm`,
      },
      {
        key: 'runner_profile' as const,
        label: onboardingStepLabel('runner_profile'),
        status: readiness && !runnerBlocker ? ('complete' as const) : ('pending' as const),
        blocker: blockerOf(runnerBlocker),
        actionUrl: `/orgs/${orgSlug}/settings/runner?${returnTo}`,
      },
      {
        key: 'first_project' as const,
        label: onboardingStepLabel('first_project'),
        status: data.project ? ('complete' as const) : ('pending' as const),
        actionUrl: `/orgs/${orgSlug}/projects/new?${returnTo}`,
      },
      {
        key: 'connected_repo' as const,
        label: onboardingStepLabel('connected_repo'),
        status:
          data.project && data.project.connectedRepo ? ('complete' as const) : ('pending' as const),
        actionUrl: projectSettingsUrl,
      },
      {
        key: 'deploy_target' as const,
        label: onboardingStepLabel('deploy_target'),
        status:
          data.project && data.project.deployTargets.length > 0
            ? ('complete' as const)
            : ('pending' as const),
        actionUrl: projectSettingsUrl,
      },
      {
        key: 'promotion_strategy' as const,
        label: onboardingStepLabel('promotion_strategy'),
        // Row existence is enough — `deferred` counts as complete so the
        // wizard can advance (#470). The promote digest (#472) reads the
        // kind to decide whether to render the Promote button or a
        // "Promotion not configured" chip.
        status:
          data.project && data.project.promotionStrategy
            ? ('complete' as const)
            : ('pending' as const),
        actionUrl: projectSettingsUrl,
      },
    ];
    return {
      steps,
      complete: steps.every((s) => s.status === 'complete'),
      project: data.project ? { slug: data.project.slug, name: data.project.name } : null,
    };
  }
}
