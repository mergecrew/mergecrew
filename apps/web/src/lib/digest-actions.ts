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

/**
 * Does the project ship through mergecrew's promote flow? With the
 * promotion strategy unset (`deferred`, or no digest at all) there is no
 * Ready to promote section, so Promote and Defer have nothing to act on.
 */
export function promotionConfigured(strategyKind: string | null | undefined): boolean {
  return (strategyKind ?? 'deferred') !== 'deferred';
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
