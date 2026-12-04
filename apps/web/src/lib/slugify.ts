/**
 * Slug helpers for the create-org and create-project forms. The rules
 * live in `@mergecrew/domain/slugs` so the forms and the API agree:
 *
 * - `slugify` fully normalizes (from a name, and on blur or submit);
 * - `slugifyDraft` is for each keystroke in a slug field and keeps a
 *   trailing dash, so "acme-billing" can be typed;
 * - `slugProblem` says why a slug can't be used (malformed, reserved).
 */
export {
  normalizeSlug as slugify,
  normalizeSlugDraft as slugifyDraft,
  slugProblem,
} from '@mergecrew/domain/slugs';
