import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ChangesetService } from './changeset.service.js';
import { ChangesetCommentService } from './changeset-comment.service.js';
import { BlockedChangesetService } from './blocked-changeset.service.js';
import { RequireRole, RoleGuard } from '../../common/role.guard.js';
import type { DecisionKind } from '@mergecrew/domain';

@Controller('v1/orgs/:slug/projects/:projectSlug')
@UseGuards(RoleGuard)
export class ChangesetController {
  constructor(
    private cs: ChangesetService,
    private comments: ChangesetCommentService,
    private blocked: BlockedChangesetService,
  ) {}

  /**
   * One page of changesets, newest first: `{ items, total, page, pageSize,
   * counts }`. `limit` defaults to 50 (max 200), `page` is 1-based, and
   * `total` / `counts` (per display status) cover every match.
   */
  @Get('changesets')
  async list(
    @Param('projectSlug') projectSlug: string,
    @Query('status') status?: string,
    @Query('run_id') runId?: string,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
  ) {
    const num = (v?: string) => {
      const n = v ? Number(v) : undefined;
      return n != null && Number.isFinite(n) ? n : undefined;
    };
    return this.cs.list(projectSlug, { status, runId, limit: num(limit), page: num(page) });
  }

  @Get('changesets/:csId')
  async get(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.cs.get(csId, projectSlug);
  }

  @Get('changesets/:csId/diff')
  async diff(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.cs.getDiff(csId, projectSlug);
  }

  /**
   * Record a decision. `promote` and `defer` don't change status (Build
   * release ships); `rollback` runs the one-click rollback, admin only.
   */
  @Post('changesets/:csId/decisions')
  @RequireRole('operator')
  async decide(
    @Param('projectSlug') projectSlug: string,
    @Param('csId') csId: string,
    @Body() body: { kind: DecisionKind; comment?: string },
  ) {
    return this.cs.decide(csId, body.kind, body.comment, projectSlug);
  }

  /**
   * One-click rollback (#287). Opens a `git revert` PR for a merged
   * changeset via the project's VCS adapter and stamps the revert PR
   * number + URL onto the changeset. Admin-only — we don't want
   * operator-tier accidentally undoing each other's merges.
   */
  @Post('changesets/:csId/rollback')
  @RequireRole('admin')
  async rollback(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.cs.rollback(csId, projectSlug);
  }

  /**
   * Drop a not-yet-promoted changeset (#471). Opens a revert PR on the
   * connected repo's base PR branch and marks the changeset so the
   * promote digest hides it permanently. Idempotent — a second call
   * returns the existing revert PR. Operator-gated, not admin: the
   * digest is operator-facing, and drops are recoverable (the user
   * just doesn't merge the revert PR).
   */
  @Post('changesets/:csId/drop')
  @RequireRole('operator')
  async drop(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.cs.drop(csId, projectSlug);
  }

  /**
   * The patch the runner kept for a changeset the blast-radius gate
   * blocked (a denied-path hit), split per file with the hits. Admin
   * only: nothing in it passed the outbound secret scan.
   */
  @Get('changesets/:csId/blocked/patch')
  @RequireRole('admin')
  async blockedPatch(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.blocked.patch(csId, projectSlug);
  }

  /** The kept patch as a `<changeset-id>.patch` download (text/x-patch), to apply by hand. */
  @Get('changesets/:csId/blocked/patch/download')
  @RequireRole('admin')
  async blockedPatchDownload(
    @Param('projectSlug') projectSlug: string,
    @Param('csId') csId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const { filename, patch } = await this.blocked.downloadPatch(csId, projectSlug);
    res.setHeader('content-type', 'text/x-patch; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="${filename}"`);
    res.setHeader('cache-control', 'no-store');
    return patch;
  }

  /**
   * Open the PR anyway for a blocked changeset with a kept patch: the
   * patch is applied server-side (no code runs), secret-scanned, pushed
   * to the changeset's branch and opened as a draft held for approval.
   */
  @Post('changesets/:csId/blocked/open-pr')
  @RequireRole('admin')
  async blockedOpenPr(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.blocked.openPr(csId, projectSlug);
  }

  /** Queue the task that produced a blocked changeset again, and dismiss the changeset. */
  @Post('changesets/:csId/blocked/run-again')
  @RequireRole('admin')
  async blockedRunAgain(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.blocked.runAgain(csId, projectSlug);
  }

  /** Dismiss a blocked changeset so it stops asking for attention. */
  @Post('changesets/:csId/blocked/dismiss')
  @RequireRole('admin')
  async blockedDismiss(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return this.blocked.dismiss(csId, projectSlug);
  }

  /**
   * Recent rollbacks for the project Guardrails settings card (#289).
   * Pulls the N most-recent one-click rollback changesets so operators
   * see the passive audit trail without opening the full log.
   */
  @Get('recent-rollbacks')
  async recentRollbacks(
    @Param('projectSlug') projectSlug: string,
    @Query('limit') limit?: string,
  ) {
    const n = limit ? Number(limit) : 3;
    return { items: await this.cs.recentRollbacks(projectSlug, Number.isFinite(n) ? n : 3) };
  }

  @Get('digest/:date')
  async digest(@Param('projectSlug') projectSlug: string, @Param('date') date: string) {
    return this.cs.digestFor(projectSlug, date);
  }

  /** Records a promote decision per changeset; ships nothing. */
  @Post('digest/:date/group-promote')
  @RequireRole('operator')
  async groupPromote(
    @Param('projectSlug') projectSlug: string,
    @Param('date') date: string,
    @Body() body: { ids: string[] },
  ) {
    return this.cs.groupPromote(projectSlug, date, body.ids);
  }

  @Get('changesets/:csId/comments')
  async listComments(@Param('projectSlug') projectSlug: string, @Param('csId') csId: string) {
    return { items: await this.comments.list(projectSlug, csId) };
  }

  @Post('changesets/:csId/comments')
  async createComment(
    @Param('projectSlug') projectSlug: string,
    @Param('csId') csId: string,
    @Body() body: {
      filePath: string;
      lineRange?: { startLine: number; endLine: number };
      body: string;
      parentId?: string;
    },
  ) {
    return this.comments.create(projectSlug, csId, body);
  }

  @Patch('changesets/:csId/comments/:commentId')
  async updateComment(
    @Param('projectSlug') projectSlug: string,
    @Param('csId') csId: string,
    @Param('commentId') commentId: string,
    @Body() body: { body?: string; resolved?: boolean },
  ) {
    return this.comments.update(projectSlug, csId, commentId, body);
  }

  @Delete('changesets/:csId/comments/:commentId')
  async deleteComment(
    @Param('projectSlug') projectSlug: string,
    @Param('csId') csId: string,
    @Param('commentId') commentId: string,
  ) {
    await this.comments.delete(projectSlug, csId, commentId);
    return { ok: true };
  }
}
