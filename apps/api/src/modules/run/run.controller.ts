import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { RunService } from './run.service.js';
import { RequireRole, RoleGuard } from '../../common/role.guard.js';

@Controller('v1/orgs/:slug/projects/:projectSlug/runs')
@UseGuards(RoleGuard)
export class RunController {
  constructor(private runs: RunService) {}

  @Get()
  async list(
    @Param('projectSlug') projectSlug: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('hasPr') hasPr?: string,
    @Query('q') q?: string,
  ) {
    return this.runs.list(projectSlug, {
      limit: limit ? Number(limit) : undefined,
      page: page ? Number(page) : undefined,
      status,
      hasPr: hasPr === 'true' || hasPr === '1' ? true : hasPr === 'false' || hasPr === '0' ? false : undefined,
      q: typeof q === 'string' ? q : undefined,
    });
  }

  @Post()
  @RequireRole('operator')
  async runNow(
    @Param('projectSlug') projectSlug: string,
    @Body() body?: { intentId?: string },
  ) {
    const intentId = typeof body?.intentId === 'string' && body.intentId ? body.intentId : undefined;
    return this.runs.runNow(projectSlug, { intentId });
  }

  @Get(':runId')
  async detail(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.get(runId, projectSlug);
  }

  @Get(':runId/full')
  async full(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.detail(runId, projectSlug);
  }

  @Post(':runId/cancel')
  @RequireRole('operator')
  async cancel(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.cancel(runId, projectSlug);
  }

  @Get(':runId/timeline')
  async timeline(
    @Param('projectSlug') projectSlug: string,
    @Param('runId') runId: string,
    @Query('after') after?: string,
  ) {
    return { items: await this.runs.timeline(runId, after, projectSlug) };
  }

  @Get(':runId/network-summary')
  async networkSummary(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.networkSummary(runId, projectSlug);
  }

  @Post(':runId/intent')
  @RequireRole('operator')
  async addIntent(
    @Param('projectSlug') _projectSlug: string,
    @Param('runId') _runId: string,
    @Body() _body: { body: string },
  ) {
    // Intent items are usually attached to a project, not a specific run.
    // V1 routes them via the IntentInbox controller; this surface is reserved.
    return { ok: true };
  }
}
