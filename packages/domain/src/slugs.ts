/**
 * Org and project slugs: how they are normalized and which ones are
 * refused. Shared by the API (the authority) and the web forms (early,
 * inline feedback), so both give the same answer. Free of runtime
 * dependencies so the web can import it into client components through
 * the `@mergecrew/domain/slugs` subpath.
 */

export const SLUG_MAX_LENGTH = 60;

/**
 * Org slugs that would shadow a fixed route (`/orgs/new`) or read as a
 * system page. An org with one of these would be unreachable or confusing.
 */
export const RESERVED_ORG_SLUGS: readonly string[] = [
  'new',
  'api',
  'app',
  'admin',
  'account',
  'auth',
  'login',
  'logout',
  'signup',
  'settings',
  'onboarding',
  'orgs',
  'projects',
  'healthz',
  'readyz',
  'help',
  'docs',
  'www',
];

/** Project slugs that would shadow a fixed route (`/orgs/:slug/projects/new`). */
export const RESERVED_PROJECT_SLUGS: readonly string[] = ['new'];

export type SlugKind = 'org' | 'project';

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Full normalization, for a slug derived from a name and for the final
 * value on blur or submit: strips accents ("Cafés" → "cafes"), lowercases,
 * collapses every run of other characters to one dash, trims leading and
 * trailing dashes, and caps the length.
 */
export function normalizeSlug(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/, '');
}

/**
 * Normalization while the user is typing in a slug field. Same as
 * `normalizeSlug`, except a trailing dash is kept so "acme-" can become
 * "acme-billing" one keystroke later.
 */
export function normalizeSlugDraft(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SLUG_MAX_LENGTH);
}

/**
 * Why a normalized slug can't be used, as a sentence for the form, or
 * null when it's fine. Doesn't know which slugs are taken; the API
 * answers that with a 409.
 */
export function slugProblem(kind: SlugKind, slug: string): string | null {
  const noun = kind === 'org' ? 'organization' : 'project';
  if (!slug) return `Enter ${kind === 'org' ? 'an' : 'a'} ${noun} slug: lowercase letters, numbers and dashes.`;
  if (slug.length > SLUG_MAX_LENGTH) return `Keep the slug to ${SLUG_MAX_LENGTH} characters or fewer.`;
  if (!SLUG_PATTERN.test(slug)) {
    return 'Use lowercase letters, numbers and single dashes, starting and ending with a letter or number.';
  }
  const reserved = kind === 'org' ? RESERVED_ORG_SLUGS : RESERVED_PROJECT_SLUGS;
  if (reserved.includes(slug)) return `"${slug}" is reserved. Pick another ${noun} slug.`;
  return null;
}
