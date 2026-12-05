/**
 * Deploy-target picker rules shared by the settings and onboarding forms.
 *
 * Only adapters a run can actually deploy through are offered. Fly.io
 * and Railway were offered before but runs never used them (#1071); a
 * project that saved one keeps the row visible with a note, and the API
 * refuses saving them again.
 */

export type AdapterId =
  | 'external-ci'
  | 'github-actions'
  | 'vercel'
  | 'netlify'
  | 'render'
  | 'aws-direct';

export const ADAPTERS: Array<{ id: AdapterId; label: string }> = [
  { id: 'external-ci', label: 'External CI/CD (just record the URL)' },
  { id: 'github-actions', label: 'GitHub Actions' },
  { id: 'vercel', label: 'Vercel' },
  { id: 'netlify', label: 'Netlify' },
  { id: 'render', label: 'Render' },
  { id: 'aws-direct', label: 'AWS (direct SDK)' },
];

const KNOWN = new Set<string>(ADAPTERS.map((a) => a.id));

export function isKnownAdapter(id: string | undefined | null): id is AdapterId {
  return typeof id === 'string' && KNOWN.has(id);
}

/**
 * What to tell the user about a saved (or about-to-be-saved) target:
 * runs only deploy the dev target, and only through supported adapters.
 */
export function deployTargetNote(kind: string, savedAdapterId?: string | null): string | null {
  if (savedAdapterId && !isKnownAdapter(savedAdapterId)) {
    return `Runs don't deploy through ${savedAdapterId}. Pick another adapter to keep deploying this target.`;
  }
  if (kind !== 'dev') {
    return 'Saved for reference only: runs deploy the dev target, and production ships through the promotion strategy.';
  }
  return null;
}
