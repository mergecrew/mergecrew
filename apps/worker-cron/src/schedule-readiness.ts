import { loadRunReadinessFacts, withTenant as dbWithTenant, type Tx } from '@mergecrew/db';
import { evaluateStoredRunReadiness, type RunReadiness } from '@mergecrew/domain';

type WithTenant = <T>(orgId: string, fn: (tx: Tx) => Promise<T>) => Promise<T>;

/**
 * Whether a due schedule may start a run: the same readiness check as
 * "Run now" and the project status (pause, runner profile and check-in,
 * LLM provider, the org's monthly spend limit, repo, dev deploy target,
 * lifecycle). Null when the project no longer exists.
 */
export async function scheduledRunReadiness(
  organizationId: string,
  projectId: string,
  deps: { withTenant?: WithTenant; env?: Record<string, string | undefined> } = {},
): Promise<RunReadiness | null> {
  const withTenant = deps.withTenant ?? dbWithTenant;
  const facts = await withTenant(organizationId, (tx) =>
    loadRunReadinessFacts(tx, organizationId, projectId),
  );
  return facts ? evaluateStoredRunReadiness(organizationId, facts, deps.env ?? process.env) : null;
}

/**
 * The info line for a skipped schedule: which project and every blocker
 * code, so "why didn't my scheduled run start" has an answer in the logs.
 */
export function scheduleSkipLog(
  projectId: string,
  readiness: RunReadiness | null,
): { fields: Record<string, unknown>; msg: string } {
  if (!readiness) {
    return {
      fields: { projectId, blockers: ['project_not_found'] },
      msg: 'skipping run.due: project not found',
    };
  }
  return {
    fields: {
      projectId,
      status: readiness.status,
      blockers: readiness.blockers.map((b) => b.code),
    },
    msg: `skipping run.due: project not ready (${readiness.blockers[0]?.message ?? readiness.status})`,
  };
}
