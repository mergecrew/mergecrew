import picomatch from 'picomatch';

/**
 * Repo-relative path globs used by `runWhen.changedPaths` (conditional
 * agents). Same picomatch semantics as blast-radius / risk-score globs
 * (`dot: true`), plus a validator so a typo fails lifecycle validation
 * instead of silently never matching.
 */

/** Returns a human-readable problem, or null when the glob is usable. */
export function validatePathGlob(glob: string): string | null {
  if (typeof glob !== 'string' || glob.trim().length === 0) return 'glob is empty';
  if (glob !== glob.trim()) return 'glob has leading or trailing whitespace';
  if (glob.startsWith('/')) return 'globs are repo-relative; drop the leading "/"';
  if (glob.includes('\\')) return 'use "/" as the path separator';
  if (glob.split('/').some((seg) => seg === '..' || seg === '.')) {
    return '"." and ".." segments never match a changed path';
  }
  const pairs: Array<[string, string]> = [
    ['[', ']'],
    ['{', '}'],
    ['(', ')'],
  ];
  for (const [open, close] of pairs) {
    let depth = 0;
    for (const ch of glob) {
      if (ch === open) depth++;
      else if (ch === close) depth--;
      if (depth < 0) break;
    }
    if (depth !== 0) return `unbalanced "${open}${close}"`;
  }
  try {
    picomatch.makeRe(glob, { dot: true, strictBrackets: true });
  } catch (e) {
    return (e as Error).message;
  }
  return null;
}

/** Paths from `paths` that match at least one glob. */
export function matchChangedPaths(globs: readonly string[], paths: readonly string[]): string[] {
  const matchers = globs.map((g) => picomatch(g, { dot: true }));
  return paths.filter((p) => matchers.some((m) => m(p)));
}
