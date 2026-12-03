import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { RunService } from './run.service.js';
import { RoleGuard } from '../../common/role.guard.js';

/** Org-wide run efficiency (all projects). The project view is on RunController. */
@Controller('v1/orgs/:slug/runs')
@UseGuards(RoleGuard)
export class RunEfficiencyController {
  constructor(private runs: RunService) {}

  /** Cost and cache efficiency over the org's last N ended runs (default 20, max 100). */
  @Get('efficiency')
  async efficiency(@Query('last') last?: string) {
    return this.runs.efficiency({ last: last ? Number(last) : undefined });
  }
}
