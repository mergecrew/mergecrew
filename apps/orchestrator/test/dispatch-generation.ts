/**
 * The runner echoes its job's dispatch generation (`credentialGeneration`)
 * in every step reply, and the orchestrator ignores a reply whose
 * generation is no longer the step's. Tests that play the runner's part
 * read it from the step row, which is what the job carried.
 */
import type { buildClientForUrl } from '@mergecrew/db';

export async function dispatchGenerationOf(
  prisma: ReturnType<typeof buildClientForUrl>,
  stepId: string,
): Promise<number> {
  const step = await prisma.agentStep.findUniqueOrThrow({
    where: { id: stepId },
    select: { credentialGeneration: true },
  });
  return step.credentialGeneration;
}
