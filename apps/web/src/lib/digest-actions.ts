/**
 * Which real action a changeset on the Digests page can take. The page
 * doesn't ship or revert anything itself: Promote sends you to Ready to
 * promote (where Build release ships), and Roll back is the same revert
 * pull request as on the changeset page.
 */
export interface DigestActionRow {
  status: string;
  prNumber?: number | null;
  revertPrNumber?: number | null;
  lastPromoteRunId?: string | null;
  droppedAt?: string | Date | null;
}

/** Listed under Ready to promote: same filter as the API's promote digest. */
export function inReadyToPromote(cs: DigestActionRow): boolean {
  return (
    cs.status === 'dev_deployed' && cs.prNumber != null && !cs.lastPromoteRunId && !cs.droppedAt
  );
}

/** Roll back applies: shipped, has a merged PR, and isn't reverted yet. */
export function canRollBack(cs: DigestActionRow): boolean {
  return cs.status === 'promoted' && cs.prNumber != null && !cs.revertPrNumber;
}
