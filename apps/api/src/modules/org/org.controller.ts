import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { OrgService } from './org.service.js';
import { RoleGuard, RequireRole } from '../../common/role.guard.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { TelemetryService } from '../../common/telemetry.service.js';
import { InvitationService } from '../invitation/invitation.service.js';
import { AUTH_STRICT_THROTTLE } from '../../common/throttle.js';

@Controller('v1')
export class OrgController {
  constructor(
    private orgs: OrgService,
    private tenant: TenantContextService,
    private telemetry: TelemetryService,
    private invitations: InvitationService,
  ) {}

  @Get('orgs')
  async list() {
    const u = this.tenant.user();
    if (!u) throw new UnauthorizedException();
    return { items: await this.orgs.listForUser(u.userId) };
  }

  @Post('orgs')
  async create(@Body() body: { name: string; slug: string; includeDemo?: boolean }) {
    const u = this.tenant.user();
    if (!u) throw new UnauthorizedException();
    // The demo project is opt-in (#955): only an explicit `true` seeds it.
    return this.orgs.create(u.userId, body.name, body.slug, {
      includeDemo: body?.includeDemo === true,
    });
  }

  /**
   * Where the signed-in root should land this user (#955): the last org
   * and project they opened, else the most recently active org, else
   * their oldest org. Only orgs they are still a member of.
   */
  @Get('me/landing')
  async landing() {
    const u = this.tenant.user();
    if (!u) throw new UnauthorizedException();
    return this.orgs.landingFor(u.userId);
  }

  /**
   * Record that the signed-in user just opened a page in this org
   * (optionally a project page). Feeds `GET /v1/me/landing`. API keys
   * aren't a person browsing, so their calls are a no-op.
   */
  @Post('orgs/:slug/visit')
  @HttpCode(204)
  async visit(@Param('slug') _slug: string, @Body() body: { projectSlug?: string | null } = {}) {
    if (this.tenant.user()?.apiKeyId) return;
    const projectSlug =
      typeof body?.projectSlug === 'string' && body.projectSlug.length <= 100
        ? body.projectSlug
        : null;
    await this.orgs.recordVisit(projectSlug);
  }

  /** Add the read-only demo project to this org on request (#955). */
  @Post('orgs/:slug/demo-project')
  @UseGuards(RoleGuard)
  @RequireRole('operator')
  async addDemoProject(@Param('slug') _slug: string) {
    return this.orgs.addDemoProject();
  }

  /** Remove this org's demo project. Only ever touches `demo` projects (#955). */
  @Delete('orgs/:slug/demo-project')
  @UseGuards(RoleGuard)
  @RequireRole('operator')
  async deleteDemoProject(@Param('slug') _slug: string) {
    return this.orgs.deleteDemoProject();
  }

  @Get('orgs/:slug')
  async detail(@Param('slug') _slug: string) {
    return this.orgs.detail();
  }

  @Patch('orgs/:slug')
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async update(
    @Param('slug') _slug: string,
    @Body() body: { name?: string; slug?: string },
  ) {
    return this.orgs.update(body);
  }

  @Get('orgs/:slug/members')
  async members(@Param('slug') _slug: string) {
    return { items: await this.orgs.listMembers() };
  }

  @Post('orgs/:slug/members')
  @Throttle(AUTH_STRICT_THROTTLE)
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async inviteMember(
    @Param('slug') _slug: string,
    @Body() body: { email: string; role: 'admin' | 'operator' | 'viewer' },
  ) {
    if (!body?.email) throw new BadRequestException('email is required');
    const role = (body.role ?? 'viewer') as 'admin' | 'operator' | 'viewer';
    if (!['admin', 'operator', 'viewer'].includes(role)) {
      throw new BadRequestException('role must be admin | operator | viewer');
    }
    // Creates a pending invitation; same response whether or not the
    // address has an account. Membership is created on acceptance.
    return this.invitations.invite(body.email, role);
  }

  @Patch('orgs/:slug/members/:id')
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async updateMember(
    @Param('slug') _slug: string,
    @Param('id') id: string,
    @Body() body: { role: 'owner' | 'admin' | 'operator' | 'viewer' },
  ) {
    if (!['owner', 'admin', 'operator', 'viewer'].includes(body?.role)) {
      throw new BadRequestException('role must be owner | admin | operator | viewer');
    }
    return this.orgs.updateMemberRole(id, body.role);
  }

  @Delete('orgs/:slug/members/:id')
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async removeMember(@Param('slug') _slug: string, @Param('id') id: string) {
    return this.orgs.removeMember(id);
  }

  /** Whether runs can start org-wide, and why not (see RunReadiness). */
  @Get('orgs/:slug/readiness')
  async readiness(@Param('slug') _slug: string) {
    return this.orgs.runReadiness();
  }

  @Get('orgs/:slug/onboarding')
  async onboarding(@Param('slug') slug: string) {
    return this.orgs.onboarding(slug);
  }

  @Get('orgs/:slug/budget')
  @UseGuards(RoleGuard)
  async budget(@Param('slug') _slug: string) {
    const org = await this.orgs.detail();
    const today = await this.orgs.todaysSpendUsd();
    const budget = org.dailyBudgetUsd === null ? null : Number(org.dailyBudgetUsd);
    return {
      dailyBudgetUsd: budget,
      todaysSpendUsd: today,
      remainingUsd: budget === null ? null : Math.max(0, budget - today),
      exceeded: budget !== null && today >= budget,
    };
  }

  @Patch('orgs/:slug/budget')
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async updateBudget(
    @Param('slug') _slug: string,
    @Body() body: { dailyBudgetUsd: number | null },
  ) {
    const updated = await this.orgs.updateBudget(body.dailyBudgetUsd);
    return {
      dailyBudgetUsd:
        updated.dailyBudgetUsd === null ? null : Number(updated.dailyBudgetUsd),
    };
  }

  /**
   * The org's monthly spend limit (#888): the org's own limit as the PATCH
   * takes it (`monthlySpendCapUsd`, null = the default), whether it's
   * turned off (`unlimited`), the limit in force (`limitUsd`, null when
   * off) and where it comes from (`limitSource`: default / custom / off),
   * month-to-date spend, whether it's reached (`exceeded`, with the
   * product `message`) and the forecast. Any member can read it.
   */
  @Get('orgs/:slug/spend-cap')
  @UseGuards(RoleGuard)
  async spendCap(@Param('slug') _slug: string) {
    return this.orgs.getSpendCap();
  }

  /**
   * Change the monthly spend limit. Admin-only. Body: a number
   * (`{ "monthlySpendCapUsd": 300 }`), null for the default limit
   * (`{ "monthlySpendCapUsd": null }`), or `{ "unlimited": true }` to
   * turn it off deliberately (`{ "unlimited": false }` turns it back on).
   * Returns the same shape as the GET.
   */
  @Patch('orgs/:slug/spend-cap')
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async updateSpendCap(
    @Param('slug') _slug: string,
    @Body() body: { monthlySpendCapUsd?: number | null; unlimited?: boolean },
  ) {
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('send monthlySpendCapUsd (a number, or null for the default) or unlimited');
    }
    await this.orgs.updateSpendCap(body);
    return this.orgs.getSpendCap();
  }

  @Get('orgs/:slug/concurrency-cap')
  @UseGuards(RoleGuard)
  async concurrencyCap(@Param('slug') _slug: string) {
    return this.orgs.getConcurrencyCap();
  }

  @Patch('orgs/:slug/concurrency-cap')
  @UseGuards(RoleGuard)
  @RequireRole('admin')
  async updateConcurrencyCap(
    @Param('slug') _slug: string,
    @Body() body: { orgConcurrencyCap: number },
  ) {
    await this.orgs.updateConcurrencyCap(body.orgConcurrencyCap);
    return this.orgs.getConcurrencyCap();
  }

  @UseGuards(RoleGuard)
  @RequireRole('admin')
  @Get('orgs/:slug/audit-log')
  async auditLog(
    @Param('slug') slug: string,
    @Res({ passthrough: true }) res: Response,
    @Query('limit') limit?: string,
    @Query('projectId') projectId?: string,
    @Query('format') format?: string,
  ) {
    if (format === 'csv') {
      const csv = await this.orgs.exportAuditLogCsv({ projectId: projectId ?? null });
      const filename = projectId
        ? `audit-log-${slug}-${projectId}.csv`
        : `audit-log-${slug}.csv`;
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="${filename}"`);
      return csv;
    }
    return {
      items: await this.orgs.listAuditLog({
        limit: limit ? Number(limit) : 100,
        projectId: projectId ?? null,
      }),
    };
  }

  @UseGuards(RoleGuard)
  @RequireRole('operator')
  @Post('orgs/:slug/pause')
  async pauseRuns(
    @Param('slug') _slug: string,
    @Body() body: { reason?: string | null } = {},
  ) {
    return this.orgs.pauseRuns(body?.reason ?? null);
  }

  @UseGuards(RoleGuard)
  @RequireRole('operator')
  @Post('orgs/:slug/resume')
  async resumeRuns(@Param('slug') _slug: string) {
    return this.orgs.resumeRuns();
  }

  @UseGuards(RoleGuard)
  @Get('orgs/:slug/telemetry')
  async telemetrySettings(@Param('slug') _slug: string) {
    return this.orgs.getTelemetrySettings();
  }

  @UseGuards(RoleGuard)
  @RequireRole('admin')
  @Patch('orgs/:slug/telemetry')
  async updateTelemetry(
    @Param('slug') _slug: string,
    @Body() body: { enabled: boolean },
  ) {
    return this.orgs.updateTelemetry(Boolean(body.enabled));
  }

  @UseGuards(RoleGuard)
  @Get('orgs/:slug/telemetry/recent')
  async telemetryRecent(@Param('slug') _slug: string) {
    const t = this.tenant.require();
    return { items: await this.telemetry.getRecent(t.organizationId) };
  }

  @UseGuards(RoleGuard)
  @Get('orgs/:slug/evals/settings')
  async evalsSettings(@Param('slug') _slug: string) {
    return this.orgs.getEvalsSettings();
  }

  @UseGuards(RoleGuard)
  @RequireRole('admin')
  @Patch('orgs/:slug/evals/settings')
  async updateEvalsSettings(
    @Param('slug') _slug: string,
    @Body() body: { enabled: boolean },
  ) {
    return this.orgs.updateEvalsSettings(Boolean(body.enabled));
  }
}
