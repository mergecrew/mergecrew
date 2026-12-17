/**
 * Deploy-target picker rules shared by the settings and onboarding forms.
 *
 * Only adapters a run can actually deploy through are offered. Fly.io
 * and Railway were offered before but runs never used them (#1071); a
 * project that saved one keeps the row visible with a note, and the API
 * refuses saving them again.
 *
 * Vercel, Netlify, Render and AWS deploy with the operator's credentials,
 * so the API only saves them for orgs the operator trusts. The picker
 * offers them only when the deploy-targets list says the org may
 * (`operatorAdaptersAllowed`).
 */

import { usesOperatorDeployCredentials } from '@mergecrew/domain';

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

/** An adapter this org can save: known, and trusted when it uses operator credentials. */
export function isOfferedAdapter(
  id: string | undefined | null,
  operatorAdaptersAllowed: boolean,
): id is AdapterId {
  return isKnownAdapter(id) && (operatorAdaptersAllowed || !usesOperatorDeployCredentials(id));
}

/** The adapters the picker shows this org. */
export function offeredAdapters(operatorAdaptersAllowed: boolean): typeof ADAPTERS {
  return ADAPTERS.filter((a) => isOfferedAdapter(a.id, operatorAdaptersAllowed));
}

/**
 * What to tell the user about a saved (or about-to-be-saved) target:
 * runs only deploy the dev target, and only through supported adapters
 * the org may use.
 */
export function deployTargetNote(
  kind: string,
  savedAdapterId?: string | null,
  operatorAdaptersAllowed = false,
): string | null {
  if (savedAdapterId && !isKnownAdapter(savedAdapterId)) {
    return `Runs don't deploy through ${savedAdapterId}. Pick another adapter to keep deploying this target.`;
  }
  if (savedAdapterId && !isOfferedAdapter(savedAdapterId, operatorAdaptersAllowed)) {
    return `Runs skip this target: ${savedAdapterId} deploys with the operator's credentials, which this organization can't use. Pick External CI/CD or GitHub Actions.`;
  }
  if (kind !== 'dev') {
    return 'Saved for reference only: runs deploy the dev target, and production ships through the promotion strategy.';
  }
  return null;
}
