/**
 * Issue-tracker picker rules for project settings.
 *
 * Only trackers runs can use are offered. Linear was offered before, but
 * runs ignored its team, filed issues without the proposed label or a
 * duplicate check, and dropped its webhooks; a project that saved it
 * keeps the row visible with a note, and the API refuses saving it again.
 */

export type TrackerId = 'github-issues';

export const TRACKERS: Array<{ id: TrackerId; label: string }> = [
  { id: 'github-issues', label: 'GitHub Issues' },
];

const OFFERED = new Set<string>(TRACKERS.map((t) => t.id));

export function isOfferedTracker(id: string | undefined | null): id is TrackerId {
  return typeof id === 'string' && OFFERED.has(id);
}

/** Display names of trackers a project may have saved before they were withdrawn. */
const WITHDRAWN: Record<string, string> = { linear: 'Linear' };

/** What to tell the user about a saved tracker runs don't use. */
export function trackerNote(savedAdapterId?: string | null): string | null {
  if (!savedAdapterId || isOfferedTracker(savedAdapterId)) return null;
  const name = Object.prototype.hasOwnProperty.call(WITHDRAWN, savedAdapterId)
    ? WITHDRAWN[savedAdapterId]
    : savedAdapterId;
  return `${name} isn't supported yet. Runs don't use it: agents' tracker tools answer that ${name} isn't supported, so they can't read or file issues. Save GitHub Issues below to use a tracker again.`;
}
