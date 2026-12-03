import type { Logger } from 'pino';
import { withSystem, withTenant } from '@mergecrew/db';

const DEDUP_WINDOW_MS = 60 * 60 * 1000; // 1h

interface SentryEvent {
  action?: string;
  data?: {
    issue?: {
      id?: string | number;
      shortId?: string;
      title?: string;
      project?: { id?: string | number; slug?: string };
    };
    event?: { issue_id?: string };
  };
  installation?: { uuid?: string };
}

/**
 * Pure routing rule, exported for tests. A target matches only on the
 * Sentry project's numeric id (globally unique on a Sentry host), and
 * only when that id was stored by `upsertErrorTarget` after the tenant's
 * own Sentry token proved access to the project (`sentryProjectId`).
 * Slugs are tenant-chosen and collide across Sentry orgs, so they are
 * never used for routing.
 */
export function matchSentryTargets<T extends { config: unknown; disabledAt?: Date | null }>(
  targets: T[],
  sentryProjectId: string | undefined,
): T[] {
  if (!sentryProjectId || !/^\d+$/.test(sentryProjectId)) return [];
  return targets.filter(
    (t) => !t.disabledAt && String((t.config as { sentryProjectId?: unknown } | null)?.sentryProjectId ?? '') === sentryProjectId,
  );
}

/**
 * Handler for `webhook.inbound`/sentry jobs. Resolves which mergecrew
 * project owns the Sentry project (by the verified Sentry project id,
 * see {@link matchSentryTargets}) and inserts a synthetic intent inbox
 * item the next discovery run will pick up. Idempotent within
 * DEDUP_WINDOW_MS via source_key.
 *
 * Returns the inserted intent's id, or null if nothing was queued (no
 * matching project, malformed payload, or duplicate suppressed).
 */
export async function handleSentryWebhook(args: {
  payload: unknown;
  logger: Logger;
}): Promise<string | null> {
  const { logger } = args;
  const ev = (args.payload ?? {}) as SentryEvent;

  const issue = ev.data?.issue;
  if (!issue) {
    logger.info({ action: ev.action }, 'sentry webhook: no issue payload');
    return null;
  }
  const issueId = String(issue.id ?? issue.shortId ?? '');
  const sentryProjectId = issue.project?.id != null ? String(issue.project.id) : undefined;
  if (!issueId || !sentryProjectId) {
    logger.warn({ issueId, sentryProjectId }, 'sentry webhook: missing issue id or project id');
    return null;
  }

  // Cross-tenant lookup by verified Sentry project id. Given the small
  // row count, fetch all sentry targets and match in memory.
  const allTargets = await withSystem((tx) =>
    tx.errorTarget.findMany({
      where: { adapterId: 'sentry' },
      select: { organizationId: true, projectId: true, config: true },
    }),
  );
  const matches = matchSentryTargets(allTargets, sentryProjectId);
  if (matches.length !== 1) {
    // 0: unmapped. >1: several projects proved access to the same Sentry
    // project; don't guess which one should receive it.
    logger.info({ sentryProjectId, matches: matches.length }, 'sentry webhook: no unique verified project mapped; ignoring');
    return null;
  }
  const match = matches[0]!;

  const sourceKey = `sentry:issue:${issueId}`;
  const since = new Date(Date.now() - DEDUP_WINDOW_MS);
  const recent = await withTenant(match.organizationId, (tx) =>
    tx.intentInboxItem.findFirst({
      where: { projectId: match.projectId, sourceKey, createdAt: { gte: since } },
    }),
  );
  if (recent) {
    logger.info({ sourceKey, sinceMs: DEDUP_WINDOW_MS }, 'sentry webhook: dedup hit; skipping');
    return null;
  }

  const title = issue.title?.trim() || `issue ${issueId}`;
  const body = `Sentry issue ${issueId}: ${title}`;
  const created = await withTenant(match.organizationId, (tx) =>
    tx.intentInboxItem.create({
      data: {
        organizationId: match.organizationId,
        projectId: match.projectId,
        submittedByUserId: null,
        body,
        sourceKey,
      },
    }),
  );
  logger.info({ id: created.id, sourceKey }, 'sentry webhook: intent created');
  return created.id;
}
