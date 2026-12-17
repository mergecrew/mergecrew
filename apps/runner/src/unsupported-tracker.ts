import { ValidationError } from '@mergecrew/domain';
import type { TrackerProvider } from '@mergecrew/adapters-tracker';

/**
 * Trackers a project may have saved that runs don't use. Linear was
 * offered before, but runs ignored its team, filed issues without the
 * proposed label or a duplicate check, and dropped its webhooks. The
 * adapter stays in `@mergecrew/adapters-tracker` for a later fix; the API
 * no longer saves it.
 */
const UNSUPPORTED_TRACKERS = new Map<string, string>([['linear', 'Linear']]);

/**
 * Stand-in for a saved tracker runs don't support: every tracker skill
 * fails with one clear message, so the agent reads why and carries on
 * instead of half using the tracker.
 */
export function unsupportedTracker(adapterId: 'linear'): TrackerProvider {
  const name = UNSUPPORTED_TRACKERS.get(adapterId) ?? adapterId;
  const refuse = async (): Promise<never> => {
    throw new ValidationError(
      `${name} isn't supported as an issue tracker yet, so this project has no tracker for runs. Don't retry; mention follow-ups in your final output instead.`,
    );
  };
  return {
    id: adapterId,
    listIssues: refuse,
    getIssue: refuse,
    createIssue: refuse,
    commentIssue: refuse,
  };
}
