import { withTenant } from '@mergecrew/db';
import { INTENT_STATUS_PICKED_UP, INTENT_STATUS_QUEUED } from '@mergecrew/domain';

export interface ClaimedIntent {
  id: string;
  body: string;
  submittedByUserId: string | null;
  sourceKey: string | null;
  contextPaths: string[];
}

/**
 * Take the oldest queued intent for this run: `queued → picked_up` with
 * `pickedUpRunId = runId`. The flip is conditional on the row still being
 * queued, so a task cancelled from the UI (or taken by a parallel run)
 * between the read and the write is never picked up; the next queued one
 * is tried instead. Returns null when nothing is queued.
 */
export async function claimQueuedIntent(
  organizationId: string,
  projectId: string,
  runId: string,
): Promise<ClaimedIntent | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const intent = await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.findFirst({
        where: { projectId, status: INTENT_STATUS_QUEUED },
        orderBy: { createdAt: 'asc' },
        select: { id: true, body: true, submittedByUserId: true, sourceKey: true, contextPaths: true },
      }),
    );
    if (!intent) return null;
    const flipped = await withTenant(organizationId, (tx) =>
      tx.intentInboxItem.updateMany({
        where: { id: intent.id, status: INTENT_STATUS_QUEUED },
        data: { status: INTENT_STATUS_PICKED_UP, pickedUpRunId: runId },
      }),
    );
    if (flipped.count === 1) return { ...intent, contextPaths: intent.contextPaths ?? [] };
  }
  return null;
}

/**
 * The instruction line that tells the Planner / PM to read the picked
 * context before planning. Empty when the task has no context paths.
 */
export function contextPathsInstruction(contextPaths: string[]): string {
  if (contextPaths.length === 0) return '';
  return (
    ' Before planning, read the repository context the submitter picked (listed in `contextPaths`):' +
    ' read each file with repo.read_file; for a folder (path ending in "/"), list it with' +
    ' repo.list_paths and read the files that matter for the task. Treat this context as the' +
    " source of truth for the task's requirements. If a path no longer exists, say so in the plan" +
    ' and carry on.'
  );
}
