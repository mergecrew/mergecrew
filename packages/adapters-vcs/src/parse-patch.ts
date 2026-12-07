import type { DiffHunk, DiffLine, PullRequestFile } from './types.js';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parse a unified-diff patch (the `patch` field GitHub returns per file)
 * into structured hunks with per-line oldLine / newLine numbers.
 *
 * Returns an empty array for empty / binary patches. Pure — no I/O.
 */
export function parseUnifiedPatch(patch: string | null | undefined): DiffHunk[] {
  if (!patch) return [];
  const out: DiffHunk[] = [];
  const lines = patch.split('\n');

  let current: DiffHunk | null = null;
  let oldCursor = 0;
  let newCursor = 0;

  for (const line of lines) {
    const m = HUNK_HEADER_RE.exec(line);
    if (m) {
      if (current) out.push(current);
      const oldStart = Number(m[1]);
      const oldLines = m[2] ? Number(m[2]) : 1;
      const newStart = Number(m[3]);
      const newLines = m[4] ? Number(m[4]) : 1;
      current = {
        oldStart,
        oldLines,
        newStart,
        newLines,
        header: m[5]?.trim() ?? '',
        lines: [],
      };
      oldCursor = oldStart;
      newCursor = newStart;
      continue;
    }
    if (!current) continue;

    // Skip the no-newline-at-eof marker line; it doesn't represent content.
    if (line.startsWith('\\ No newline')) continue;

    const first = line.charAt(0);
    let entry: DiffLine;
    if (first === '+') {
      entry = { type: 'add', oldLine: null, newLine: newCursor++, content: line.slice(1) };
    } else if (first === '-') {
      entry = { type: 'del', oldLine: oldCursor++, newLine: null, content: line.slice(1) };
    } else if (first === ' ') {
      entry = { type: 'context', oldLine: oldCursor++, newLine: newCursor++, content: line.slice(1) };
    } else {
      // Unknown prefix (could be EOL artifact). Treat as context with the
      // raw content so the renderer doesn't drop visible characters.
      entry = { type: 'context', oldLine: oldCursor++, newLine: newCursor++, content: line };
    }
    current.lines.push(entry);
  }
  if (current) out.push(current);
  return out;
}

/** One file of a multi-file `git diff` patch. */
export interface PatchFile extends PullRequestFile {
  /** A binary change (`GIT binary patch` / `Binary files … differ`): no hunks. */
  binary: boolean;
}

const C_ESCAPES: Record<string, number> = {
  n: 10,
  t: 9,
  r: 13,
  a: 7,
  b: 8,
  f: 12,
  v: 11,
  '"': 34,
  '\\': 92,
};

/** Undo git's C-style quoting of a path with special characters. */
export function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s;
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += oct[0].length;
    } else {
      const next = body[i + 1] ?? '';
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** A `--- a/x` / `+++ b/x` path without its prefix; null for /dev/null. */
function headerPath(raw: string): string | null {
  // A trailing tab (and timestamp) may follow the path.
  const p = unquoteGitPath(raw.replace(/\t.*$/, ''));
  if (p === '/dev/null') return null;
  return p.replace(/^[ab]\//, '');
}

/**
 * Split a whole `git diff` patch (several files) into per-file entries
 * with parsed hunks, in the shape the changeset diff view renders. Pure
 * and best-effort: a chunk whose path can't be read is skipped.
 */
export function splitGitPatch(patch: string | null | undefined): PatchFile[] {
  if (!patch) return [];
  const out: PatchFile[] = [];
  const chunks = patch.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '));
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    let minus: string | null | undefined;
    let plus: string | null | undefined;
    let renameFrom: string | undefined;
    let renameTo: string | undefined;
    let added = false;
    let removed = false;
    let binary = false;
    for (const line of lines.slice(1)) {
      if (line.startsWith('@@') || line.startsWith('diff --git ')) break;
      if (line.startsWith('--- ')) minus = headerPath(line.slice(4));
      else if (line.startsWith('+++ ')) plus = headerPath(line.slice(4));
      else if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice(12));
      else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice(10));
      else if (line.startsWith('new file mode')) added = true;
      else if (line.startsWith('deleted file mode')) removed = true;
      else if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line))
        binary = true;
    }
    // Mode-only and binary changes have no ---/+++ lines: read the header.
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[0] ?? '');
    const headA = head ? head[1]! : null;
    const headB = head ? head[2]! : null;
    const newPath = renameTo ?? (plus !== undefined ? plus : removed ? null : headB);
    const oldPath = renameFrom ?? (minus !== undefined ? minus : added ? null : headA);
    const filePath = newPath ?? oldPath;
    if (!filePath) continue;
    const hunks = binary ? [] : parseUnifiedPatch(chunk.replace(/\n$/, ''));
    let additions = 0;
    let deletions = 0;
    for (const h of hunks) {
      for (const l of h.lines) {
        if (l.type === 'add') additions++;
        else if (l.type === 'del') deletions++;
      }
    }
    const status = renameTo ? 'renamed' : added ? 'added' : removed ? 'removed' : 'modified';
    out.push({
      path: filePath,
      oldPath: status === 'renamed' ? (oldPath ?? null) : null,
      status,
      additions,
      deletions,
      hunks,
      binary,
    });
  }
  return out;
}
