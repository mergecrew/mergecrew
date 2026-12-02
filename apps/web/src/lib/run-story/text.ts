/** Small text helpers shared by the run-story summarizers. */

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/** Cut `s` to `max` characters on a word boundary, adding an ellipsis. */
export function truncate(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

/** “text” in curly quotes, truncated. */
export function quote(s: string, max = 48): string {
  return `“${truncate(s, max)}”`;
}

/** "a", "a and b", "a, b and 3 more". */
export function listSome(items: string[], show = 2): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  if (items.length <= show + 1) {
    return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  }
  return `${items.slice(0, show).join(', ')} and ${items.length - show} more`;
}

/**
 * Plain text from a markdown snippet: drops emphasis markers, link
 * targets and heading hashes but keeps inline `code` backticks (the UI
 * renders them as code).
 */
export function stripMarkdown(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .trim();
}

/** The first `n` sentences of a paragraph, capped at `max` characters. */
export function firstSentences(s: string, n: number, max = 320): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  // A sentence ends at . ! ? followed by a space and an uppercase letter,
  // a digit or a quote. Avoids cutting "e.g. foo" or "v1.2".
  const re = /[.!?](?=\s+["“'`(A-Z0-9])/g;
  let end = flat.length;
  let count = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(flat))) {
    // Not inside an inline `code` span ("`a ?? 0`").
    if ((flat.slice(0, m.index).match(/`/g)?.length ?? 0) % 2 === 1) continue;
    count++;
    if (count === n) {
      end = m.index + 1;
      break;
    }
  }
  return truncate(flat.slice(0, end), max);
}

/** Paragraphs of a markdown document (blank-line separated, trimmed). */
export function paragraphs(md: string): string[] {
  return md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Longest shared directory of `paths` ("src/cart/"), or "" when none. */
export function commonDir(paths: string[]): string {
  if (paths.length === 0) return '';
  const dirs = paths.map((p) => p.split('/').slice(0, -1));
  const first = dirs[0]!;
  let i = 0;
  while (i < first.length && dirs.every((d) => d[i] === first[i])) i++;
  return i === 0 ? '' : `${first.slice(0, i).join('/')}/`;
}

/** Parent directory of a path ("src/cart/"), or "" for a root file. */
export function parentDir(path: string): string {
  const parts = path.split('/');
  return parts.length > 1 ? `${parts.slice(0, -1).join('/')}/` : '';
}

/** Host of a URL without "www.", or the input when it doesn't parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** `url` when it is an http(s) URL without credentials, otherwise null. */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** "4 min 12 s", "38 s", "1 h 5 min". */
export function humanDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  if (s < 1) return 'under a second';
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** "$3.44", "<$0.01", "$0". */
export function usd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

/** Lines added / removed between two snippets, ignoring shared leading and trailing lines. */
export function lineDelta(before: string, after: string): { added: number; removed: number } {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  return { removed: endA - start + 1, added: endB - start + 1 };
}

/** Line count of a file body ("a\nb\n" is 2 lines). */
export function lineCount(content: string): number {
  if (content === '') return 0;
  const n = content.split('\n').length;
  return content.endsWith('\n') ? n - 1 : n;
}

/** "Planner", "source checker" from "source-checker" / "source_checker". */
export function humanizeRef(ref: string): string {
  return ref.replace(/[-_]+/g, ' ').trim();
}
