import { ValidationError } from '@mergecrew/domain';
import { diceSimilarity } from '../workspace.js';

/**
 * Pure helpers that turn the repo skills' most common failures into
 * short, actionable tool errors (or make the call succeed outright), so
 * an agent fixes its next call instead of retrying the same one.
 */

// ─── repo.search: regex compilation ─────────────────────────────────────────

/** Inline flags we translate from PCRE/Python syntax to RegExp flags. */
const INLINE_FLAG_MAP: Record<string, string> = { i: 'i', m: 'm', s: 's' };
const LEADING_FLAG_GROUP = /^\(\?([A-Za-z]+)\)/;
const LATER_FLAG_GROUP = /\(\?[A-Za-z]+\)/;

/**
 * Compile an agent-supplied regex. Leading inline flag groups such as
 * `(?i)`, `(?m)`, `(?s)` or `(?im)` become RegExp flags; Python-style
 * named groups `(?P<name>…)` become `(?<name>…)`. Anything JavaScript
 * still rejects becomes a ValidationError naming the problem and the fix.
 */
export function compileSearchRegex(query: string, opts: { ignoreCase?: boolean } = {}): RegExp {
  let src = query;
  const flags = new Set<string>();
  if (opts.ignoreCase) flags.add('i');
  for (let m = LEADING_FLAG_GROUP.exec(src); m; m = LEADING_FLAG_GROUP.exec(src)) {
    const unsupported = [...m[1]!].filter((f) => !INLINE_FLAG_MAP[f]);
    if (unsupported.length) {
      throw new ValidationError(
        `repo.search: inline flag (?${unsupported.join('')}) is not supported. Remove it; only (?i), (?m) and (?s) are understood at the start of the pattern (or pass ignore_case: true).`,
      );
    }
    for (const f of m[1]!) flags.add(INLINE_FLAG_MAP[f]!);
    src = src.slice(m[0].length);
  }
  const later = LATER_FLAG_GROUP.exec(src);
  if (later) {
    throw new ValidationError(
      `repo.search: inline flag group ${later[0]} only works at the very start of the pattern. Move it to the start, or drop it and pass ignore_case: true.`,
    );
  }
  src = src.replace(/\(\?P</g, '(?<');
  try {
    return new RegExp(src, [...flags].join(''));
  } catch (err) {
    const raw = String((err as Error)?.message ?? err);
    // "Invalid regular expression: /x(/i: Unterminated group" → "Unterminated group"
    const reason = raw.replace(/^Invalid regular expression: \/.*\/[a-z]*: /s, '');
    throw new ValidationError(`repo.search: invalid regex (${reason}). ${regexHint(reason, src)}`);
  }
}

function regexHint(reason: string, src: string): string {
  const literal = 'Or set regex: false to search for the text literally.';
  if (/unterminated group|unmatched '\)'|lone quantifier brackets/i.test(reason)) {
    return `Escape literal parentheses or brackets with a backslash, e.g. \\( \\) \\{ \\}. ${literal}`;
  }
  if (/nothing to repeat/i.test(reason)) {
    if (/\*\+|\+\+|\?\+|\}\+/.test(src)) {
      return `Possessive quantifiers (*+, ++, ?+) are not supported in JavaScript; use a plain * or +. ${literal}`;
    }
    return `A *, +, ? or { has nothing before it; escape it as \\*, \\+, \\? or \\{ to match the character itself. ${literal}`;
  }
  if (/unterminated character class/i.test(reason)) {
    return `Escape a literal [ as \\[. ${literal}`;
  }
  if (/at end of pattern/i.test(reason)) {
    return `The pattern ends in a lone backslash; escape it as \\\\. ${literal}`;
  }
  if (/invalid group/i.test(reason)) {
    return `JavaScript regex does not support this group syntax (atomic (?>…), conditionals, comments (?#…)); use a plain (…) or (?:…) group. ${literal}`;
  }
  return literal;
}

/** True when a literal query looks like it was meant as a regex. */
export function looksLikeRegex(query: string): boolean {
  return /\\[dswbDSWB]|\.\*|\.\+|\[[^\]]+\]|\(\?|\|/.test(query) || /^\^|\$$/.test(query);
}

// ─── repo.edit_file: ambiguous / missing old_string ─────────────────────────

const MAX_SNIPPETS = 5;
const SNIPPET_LINE_CHARS = 160;

function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

/** 1-based line number of `offset`. */
function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** `  11 | text` lines around `line`, marking the lines in [from, to] with `>`. */
function snippet(lines: string[], from: number, to: number, context = 1): string {
  const a = Math.max(1, from - context);
  const b = Math.min(lines.length, to + context);
  const width = String(b).length;
  const out: string[] = [];
  for (let n = a; n <= b; n++) {
    const text = (lines[n - 1] ?? '').replace(/\r$/, '');
    const clipped = text.length > SNIPPET_LINE_CHARS ? `${text.slice(0, SNIPPET_LINE_CHARS)}…` : text;
    out.push(`${n >= from && n <= to ? '>' : ' '} ${String(n).padStart(width)} | ${clipped}`);
  }
  return out.join('\n');
}

/** Error text for an `old_string` that occurs `count` (> 1) times. */
export function describeAmbiguousEdit(path: string, content: string, oldStr: string, count: number): string {
  const starts = lineStarts(content);
  const lines = content.split('\n');
  const spans: Array<[number, number]> = [];
  const oldLines = oldStr.replace(/\n$/, '').split('\n').length;
  for (let i = content.indexOf(oldStr); i !== -1 && spans.length < count; i = content.indexOf(oldStr, i + oldStr.length)) {
    const first = lineOf(starts, i);
    spans.push([first, first + oldLines - 1]);
  }
  const lineList = spans.map(([a]) => a).join(', ');
  const shown = spans.slice(0, MAX_SNIPPETS).map(([a, b]) => snippet(lines, a, b));
  const more = spans.length > MAX_SNIPPETS ? `\n(${spans.length - MAX_SNIPPETS} more matches not shown)` : '';
  return (
    `repo.edit_file: old_string matches ${count} places in ${path} (starting at lines ${lineList}), so nothing was changed. ` +
    `Add a few surrounding lines to old_string so it matches exactly one place, or pass replace_all: true to change all ${count}.\n` +
    shown.join('\n---\n') +
    more
  );
}

/** Error text for an `old_string` that does not occur in the file. */
export function describeEditMiss(path: string, content: string, oldStr: string): string {
  const head = `repo.edit_file: old_string was not found in ${path}, so nothing was changed.`;
  const lines = content.split('\n');

  // Whitespace-only differences (indentation, tabs vs spaces, trailing spaces).
  const ws = whitespaceInsensitiveMatch(content, oldStr);
  if (ws) {
    return (
      `${head} It matches lines ${ws.from}-${ws.to} only if whitespace is ignored: the indentation or spacing differs. ` +
      `Copy old_string exactly from these lines:\n${snippet(lines, ws.from, ws.to, 0)}`
    );
  }

  const advice = 'Re-read the file with repo.read_file (use offset/limit around the spot) and copy the text exactly, including indentation.';
  const probe = oldStr
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length >= 3);
  if (!probe || lines.length > 20_000) return `${head} ${advice}`;
  const target = probe.slice(0, 300);
  const scored: Array<{ n: number; s: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (t.length < 3) continue;
    const s = diceSimilarity(t.slice(0, 300), target);
    if (s >= 0.5) scored.push({ n: i + 1, s });
  }
  scored.sort((a, b) => b.s - a.s || a.n - b.n);
  const best = scored.slice(0, 3).sort((a, b) => a.n - b.n);
  if (best.length === 0) return `${head} No similar line exists either; the file may have changed. ${advice}`;
  return `${head} ${advice} Closest lines to the first line of old_string:\n${best.map(({ n }) => snippet(lines, n, n, 0)).join('\n')}`;
}

function whitespaceInsensitiveMatch(content: string, oldStr: string): { from: number; to: number } | null {
  const tokens = oldStr.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || content.length > 2_000_000) return null;
  const re = new RegExp(tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'));
  const m = re.exec(content);
  if (!m) return null;
  const starts = lineStarts(content);
  return { from: lineOf(starts, m.index), to: lineOf(starts, m.index + Math.max(0, m[0].length - 1)) };
}
