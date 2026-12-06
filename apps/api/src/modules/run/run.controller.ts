import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { RunService } from './run.service.js';
import { StepActivityService } from './step-activity.service.js';
import { RequireRole, RoleGuard } from '../../common/role.guard.js';

@Controller('v1/orgs/:slug/projects/:projectSlug/runs')
@UseGuards(RoleGuard)
export class RunController {
  constructor(
    private runs: RunService,
    private stepActivity: StepActivityService,
  ) {}

  /** Cost and cache efficiency over the project's last N ended runs (default 20, max 100). */
  @Get('efficiency')
  async efficiency(@Param('projectSlug') projectSlug: string, @Query('last') last?: string) {
    return this.runs.efficiency({ projectSlug, last: last ? Number(last) : undefined });
  }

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

  /**
   * Run now. An empty body starts one run as before; `{ intentId }`
   * starts it on that task. Options (Run-now dialog): `intentIds` or
   * `next`, `instruction`, `budgetProfile`, `usdCap`, `planOnly`; see
   * RunService.runNow.
   */
  @Post()
  @RequireRole('operator')
  async runNow(@Param('projectSlug') projectSlug: string, @Body() body?: unknown) {
    return this.runs.runNow(projectSlug, body ?? {});
  }

  /** What the Run-now dialog can offer (queued tasks, budget profiles, limits). */
  @Get('options')
  async runNowOptions(@Param('projectSlug') projectSlug: string) {
    return this.runs.runNowOptions(projectSlug);
  }

  @Get(':runId')
  async detail(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.get(runId, projectSlug);
  }

  @Get(':runId/full')
  async full(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.detail(runId, projectSlug);
  }

  /** The run's cost, input split by cache bucket, cache hit share and per-agent cost. */
  @Get(':runId/cost-metrics')
  async costMetrics(@Param('projectSlug') projectSlug: string, @Param('runId') runId: string) {
    return this.runs.cost(runId, projectSlug);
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

  /**
   * One agent step's activity: the step, its tool calls in order (inputs
   * and outputs capped), its output and, once it ended, the agent's
   * messages. `afterSequence` returns only newer tool calls, for polling
   * while the step runs.
   */
  @Get(':runId/steps/:stepId/activity')
  async stepActivityFor(
    @Param('projectSlug') projectSlug: string,
    @Param('runId') runId: string,
    @Param('stepId') stepId: string,
    @Query('afterSequence') afterSequence?: string,
  ) {
    return this.stepActivity.activity(projectSlug, runId, stepId, afterSequence);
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
