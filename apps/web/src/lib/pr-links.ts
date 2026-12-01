/**
 * Safe outbound links to a changeset's pull requests.
 *
 * `prUrl`, `revertPrUrl` and `dropRevertPrUrl` are stored strings that
 * end up in an `href`. Only render them when they parse as an `https:`
 * URL on a known VCS host, so a bad row can never become a
 * `javascript:` / `data:` link or point the operator at an arbitrary
 * site. Kept free of `@/` imports so vitest can load it directly.
 */

/** Hosts we open pull requests on. GitHub is the only VCS adapter today. */
export const VCS_WEB_HOSTS: readonly string[] = ['github.com'];

/**
 * Returns the normalized URL when `raw` is an `https:` URL on one of
 * `allowedHosts` (no embedded credentials), otherwise null.
 */
export function safeVcsUrl(
  raw: unknown,
  allowedHosts: readonly string[] = VCS_WEB_HOSTS,
): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!allowedHosts.some((h) => h.toLowerCase() === host)) return null;
  return url.href;
}

/** Pull the trailing `/pull/<n>` number off a PR URL when the row lacks one. */
function numberFromPrUrl(href: string): number | null {
  const m = /\/pull\/(\d+)(?:[/?#]|$)/.exec(href);
  return m ? Number(m[1]) : null;
}

export interface PrLink {
  href: string;
  /** e.g. "PR #12", or "PR" when the number is unknown. */
  label: string;
  number: number | null;
}

/**
 * Builds the `PR #n` link for a changeset-like row, or null when there
 * is no safe URL to link to.
 */
export function prLinkFor(
  url: unknown,
  number?: number | null,
  allowedHosts: readonly string[] = VCS_WEB_HOSTS,
): PrLink | null {
  const href = safeVcsUrl(url, allowedHosts);
  if (!href) return null;
  const n =
    typeof number === 'number' && Number.isInteger(number) && number > 0
      ? number
      : numberFromPrUrl(href);
  return { href, label: n != null ? `PR #${n}` : 'PR', number: n };
}

interface MinimalEv {
  type: string;
  payload?: unknown;
}

/**
 * Timeline events that carry a PR (`CHANGESET_OPENED`,
 * `CHANGESET_REVIEW_POSTED`) get a link to it beside the row.
 */
export function timelinePrLinkFor(event: MinimalEv): { href: string; label: string } | null {
  if (event.type !== 'CHANGESET_OPENED' && event.type !== 'CHANGESET_REVIEW_POSTED') return null;
  const p = (event.payload ?? {}) as { prUrl?: unknown; prNumber?: number | null };
  const link = prLinkFor(p.prUrl, p.prNumber);
  return link ? { href: link.href, label: `${link.label} ↗` } : null;
}
