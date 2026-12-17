/**
 * Settings deep links (`…/settings#blast-radius-denied-paths`): scroll the
 * element the URL fragment names into view and highlight it briefly, so
 * someone arriving from a link sees which field it meant. No `@/`
 * imports, so vitest loads it directly.
 */

/** Classes added while highlighted (kept literal so Tailwind generates them). */
export const HASH_HIGHLIGHT_CLASSES = [
  'outline-solid',
  'outline-2',
  'outline-offset-4',
  'outline-accent',
  'bg-accent-tint',
];

export const HASH_HIGHLIGHT_MS = 2400;

/**
 * Highlight the element `hash` names. Returns the element, or null when
 * the fragment is empty or names nothing on the page.
 */
export function highlightHashTarget(
  doc: Document,
  hash: string,
  opts: { ms?: number; smooth?: boolean } = {},
): HTMLElement | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const el = doc.getElementById(id);
  if (!el) return null;
  el.scrollIntoView?.({ behavior: opts.smooth ? 'smooth' : 'auto', block: 'start' });
  el.classList.add(...HASH_HIGHLIGHT_CLASSES);
  el.setAttribute('data-hash-highlight', '');
  setTimeout(() => {
    el.classList.remove(...HASH_HIGHLIGHT_CLASSES);
    el.removeAttribute('data-hash-highlight');
  }, opts.ms ?? HASH_HIGHLIGHT_MS);
  return el;
}
