import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { RequireRole, RoleGuard } from '../../common/role.guard.js';
import { IntentInboxService, type CreateIntentInput } from './intent-inbox.service.js';

/**
 * Tasks ("intents") queued for a project. The Planner / PM of the next
 * run takes the oldest queued one. Reads are open to every member;
 * queueing, cancelling and browsing the repo for context need operator.
 */
@Controller('v1/orgs/:slug/projects/:projectSlug/intent-inbox')
@UseGuards(RoleGuard)
export class IntentInboxController {
  constructor(private intents: IntentInboxService) {}

  @Get()
  async list(@Param('projectSlug') projectSlug: string) {
    return this.intents.list(projectSlug);
  }

  /** Budget profiles and the connected repo the "New task" form can offer. */
  @Get('options')
  async options(@Param('projectSlug') projectSlug: string) {
    return this.intents.options(projectSlug);
  }

  /** Markdown files and folders in the connected repo, for the context picker. */
  @Get('repo-tree')
  @RequireRole('operator')
  async repoTree(@Param('projectSlug') projectSlug: string) {
    return this.intents.repoTree(projectSlug);
  }

  @Post()
  @RequireRole('operator')
  async create(@Param('projectSlug') projectSlug: string, @Body() body: CreateIntentInput) {
    return this.intents.create(projectSlug, body ?? {});
  }

  @Post(':intentId/cancel')
  @RequireRole('operator')
  async cancel(
    @Param('projectSlug') projectSlug: string,
    @Param('intentId', new ParseUUIDPipe()) intentId: string,
  ) {
    return this.intents.cancel(projectSlug, intentId);
  }
}
