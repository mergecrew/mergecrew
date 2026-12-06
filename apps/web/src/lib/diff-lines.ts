/**
 * Line classification and colours for unified diffs, shared by the
 * changeset diff page (structured hunks from the API) and raw diff text
 * (eval runs). Pure: no React, no I/O.
 */

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'file-header' | 'context';

export interface ClassifiedDiffLine {
  kind: DiffLineKind;
  text: string;
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

// Lines git prints between `diff --git` and the first hunk of a file.
const FILE_HEADER_RE =
  /^(diff |index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|Binary files)/;

/**
 * Classify every line of a unified diff.
 *
 * `+++ b/file` and `--- a/file` are file headers only before a file's
 * first hunk; inside a hunk the same text is a real added or removed line
 * (for example a removed SQL comment `-- note` shows up as `--- note`).
 * The hunk header's line counts say where a hunk ends, so a following
 * file's `---`/`+++` pair is recognised even without a `diff --git` line.
 */
export function classifyUnifiedDiff(text: string): ClassifiedDiffLine[] {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  const out: ClassifiedDiffLine[] = [];
  // Old/new lines left in the current hunk. `counted` is false when the
  // header had no counts we could read (e.g. a combined `@@@` diff): then
  // the hunk runs until the next header or `diff` line.
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  let counted = false;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      const m = HUNK_HEADER_RE.exec(line);
      inHunk = true;
      counted = m !== null;
      if (m) {
        oldLeft = m[1] === undefined ? 1 : Number(m[1]);
        newLeft = m[2] === undefined ? 1 : Number(m[2]);
      }
      out.push({ kind: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('diff ')) inHunk = false;

    if (inHunk) {
      const first = line.charAt(0);
      if (first === '+') {
        out.push({ kind: 'add', text: line });
        newLeft--;
      } else if (first === '-') {
        out.push({ kind: 'del', text: line });
        oldLeft--;
      } else {
        // Context, or the `\ No newline at end of file` marker.
        out.push({ kind: 'context', text: line });
        if (first !== '\\') {
          oldLeft--;
          newLeft--;
        }
      }
      if (counted && oldLeft <= 0 && newLeft <= 0) inHunk = false;
      continue;
    }

    out.push({ kind: FILE_HEADER_RE.test(line) ? 'file-header' : 'context', text: line });
  }
  return out;
}

/**
 * Tailwind classes per line kind. Backgrounds are the theme's soft
 * tokens; text, marker and line-number colours meet WCAG AA (4.5:1) on
 * them. Colour is never the only signal: rows keep their `+`/`-` marker.
 */
export const DIFF_LINE_TONE: Record<DiffLineKind, { row: string; marker: string; lineNo: string }> =
  {
    add: { row: 'bg-positive-soft text-ink', marker: 'text-ink-2', lineNo: 'text-ink-3' },
    del: { row: 'bg-energy-soft text-ink', marker: 'text-ink-2', lineNo: 'text-ink-3' },
    hunk: { row: 'bg-accent-tint text-ink-3', marker: 'text-ink-3', lineNo: 'text-ink-3' },
    'file-header': { row: 'font-semibold text-ink-2', marker: 'text-ink-2', lineNo: 'text-muted' },
    context: { row: 'text-ink', marker: 'text-muted', lineNo: 'text-muted' },
  };
