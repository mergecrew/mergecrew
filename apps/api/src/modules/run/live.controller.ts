import { Controller, Get, Param, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { LiveService, toLiveEvent } from './live.service.js';
import { EventlogService } from '../../common/eventlog.service.js';
import { RoleGuard } from '../../common/role.guard.js';

/**
 * Project "Live" page (#957). `GET live` is one snapshot of every active
 * run; `GET live/stream` is an SSE feed of the project's timeline,
 * trimmed to what the page animates. The browser reconnects on its own
 * and re-reads the snapshot on every (re)connect, so no replay is kept
 * here.
 */
@Controller('v1/orgs/:slug/projects/:projectSlug/live')
@UseGuards(RoleGuard)
export class LiveController {
  constructor(
    private live: LiveService,
    private elSvc: EventlogService,
  ) {}

  @Get()
  async snapshot(@Param('projectSlug') projectSlug: string) {
    return this.live.snapshot(projectSlug);
  }

  @Get('stream')
  async stream(@Param('projectSlug') projectSlug: string, @Req() req: Request, @Res() res: Response) {
    // Ownership check before anything is streamed: the Redis channel has
    // no RLS, so the project must be proven to belong to the tenant org
    // first. An unknown or foreign project is a plain 404.
    const project = await this.live.project(projectSlug);

    res.set({
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    // Ask the browser to wait a little before reconnecting after a drop.
    safeWrite(res, 'retry: 5000\n\n');

    const unsubscribe = await this.elSvc
      .pubsubHandle()
      .subscribe(`project:${project.id}`, (msg: unknown) => {
        const e = toLiveEvent(msg as Record<string, unknown>);
        // Belt and braces: the channel is keyed by project id, but never
        // forward an event stamped with another org.
        const org = (msg as { organizationId?: unknown } | null)?.organizationId;
        if (!e || (typeof org === 'string' && org !== project.organizationId)) return;
        safeWrite(res, `id: ${e.id}\nevent: live\ndata: ${JSON.stringify(e)}\n\n`);
      });

    const heartbeat = setInterval(() => {
      safeWrite(res, `event: heartbeat\ndata: ${JSON.stringify({ now: new Date().toISOString() })}\n\n`);
    }, 15_000);

    req.on('close', async () => {
      clearInterval(heartbeat);
      try {
        await unsubscribe();
      } catch {
        /* ignore */
      }
    });
  }
}

function safeWrite(res: Response, chunk: string) {
  try {
    res.write(chunk);
  } catch {
    /* client went away */
  }
}
