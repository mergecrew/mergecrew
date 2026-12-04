import { evaluateStoredRunReadiness, type RunReadiness } from '@mergecrew/domain';
import { loadRunReadinessFacts, loadRunReadinessOrgFacts } from '@mergecrew/db';
import type { PrismaService } from './prisma.service.js';

/**
 * Run readiness for the API: the shared check from `@mergecrew/domain`
 * over facts loaded by `@mergecrew/db`. The project status (sidebar,
 * Status tile), "Run now" and the Run-now dialog all read it from here;
 * the scheduler runs the same check.
 */
export async function projectRunReadiness(
  prisma: Pick<PrismaService, 'withTenant'>,
  organizationId: string,
  projectId: string,
): Promise<RunReadiness | null> {
  const facts = await prisma.withTenant(organizationId, (tx) =>
    loadRunReadinessFacts(tx, organizationId, projectId),
  );
  return facts ? evaluateStoredRunReadiness(organizationId, facts) : null;
}

/** Org-level readiness (pause, runner, LLM): the org dashboard's Status tile. */
export async function orgRunReadiness(
  prisma: Pick<PrismaService, 'withTenant'>,
  organizationId: string,
): Promise<RunReadiness | null> {
  const facts = await prisma.withTenant(organizationId, (tx) =>
    loadRunReadinessOrgFacts(tx, organizationId),
  );
  return facts ? evaluateStoredRunReadiness(organizationId, facts) : null;
}
