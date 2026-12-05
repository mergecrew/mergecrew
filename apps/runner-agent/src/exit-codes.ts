/**
 * Process exit codes. Restart policies and supervisors key off them:
 *
 *   0  stopped (SIGINT / SIGTERM), or a per-step agent whose step ended
 *   1  unexpected error
 *   2  bad configuration or setup (flags, Docker socket, workspace mount)
 *   4  every token was rejected: revoked, unknown, or a one-time code
 *      that was already used or expired. Retrying can't help.
 */
export const EXIT_OK = 0;
export const EXIT_CONFIG = 2;
export const EXIT_TOKEN_REJECTED = 4;

/** How one token's poller ended. */
export type PollerEnd =
  /** SIGINT / SIGTERM. */
  | 'stopped'
  /** The API refused the token (401) or the one-time code. */
  | 'rejected'
  /** A per-step agent's step is over and its token was retired. */
  | 'finished';

/** Exit code once every poller has ended. */
export function exitCodeFor(ends: PollerEnd[]): number {
  if (ends.includes('stopped')) return EXIT_OK;
  return ends.includes('rejected') ? EXIT_TOKEN_REJECTED : EXIT_OK;
}

/**
 * How long a long-lived agent waits before exiting on a rejected token.
 * `--restart unless-stopped` restarts a container whatever its exit
 * code, so exiting at once would retry the dead token every minute
 * forever. Waiting turns that into one attempt an hour; SIGTERM
 * (`docker stop`) still ends the wait at once. Per-step agents exit
 * without waiting.
 */
export const REJECTED_EXIT_DELAY_MS = 60 * 60 * 1000;
