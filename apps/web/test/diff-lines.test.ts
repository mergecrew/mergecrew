import { describe, expect, it } from 'vitest';
import { classifyUnifiedDiff, DIFF_LINE_TONE, type DiffLineKind } from '../src/lib/diff-lines';

const kinds = (text: string): DiffLineKind[] => classifyUnifiedDiff(text).map((l) => l.kind);

describe('classifyUnifiedDiff', () => {
  it('classifies add, remove, hunk, file-header and context lines', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@ export function a() {',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 3;',
      ' return x + y;',
    ].join('\n');
    expect(kinds(diff)).toEqual([
      'file-header',
      'file-header',
      'file-header',
      'file-header',
      'hunk',
      'context',
      'del',
      'add',
      'context',
    ]);
  });

  it('keeps the original text, markers included', () => {
    const [, add] = classifyUnifiedDiff('@@ -0,0 +1 @@\n+hello');
    expect(add).toEqual({ kind: 'add', text: '+hello' });
  });

  it('treats +++/--- inside a hunk as real added/removed lines', () => {
    // A removed SQL comment `-- old` and an added `++ counter` line.
    const diff = ['@@ -1,2 +1,2 @@', '--- old', '+++ counter', ' keep'].join('\n');
    expect(kinds(diff)).toEqual(['hunk', 'del', 'add', 'context']);
  });

  it("recognises the next file's headers once a hunk's line counts are used up", () => {
    const diff = [
      '--- a/one.txt',
      '+++ b/one.txt',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '--- a/two.txt',
      '+++ b/two.txt',
      '@@ -1,2 +1 @@',
      ' same',
      '-gone',
    ].join('\n');
    expect(kinds(diff)).toEqual([
      'file-header',
      'file-header',
      'hunk',
      'del',
      'add',
      'file-header',
      'file-header',
      'hunk',
      'context',
      'del',
    ]);
  });

  it('does not count the no-newline marker as a hunk line', () => {
    const diff = ['@@ -1 +1 @@', '-a', '\\ No newline at end of file', '+b'].join('\n');
    expect(kinds(diff)).toEqual(['hunk', 'del', 'context', 'add']);
  });

  it('treats text before the first hunk that is not a git header as context', () => {
    expect(kinds('Agent notes\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-1\n+2')).toEqual([
      'context',
      'file-header',
      'file-header',
      'hunk',
      'del',
      'add',
    ]);
  });

  it('handles empty input and CRLF line endings', () => {
    expect(kinds('')).toEqual(['context']);
    expect(kinds('@@ -1 +1 @@\r\n-a\r\n+b\r\n')).toEqual(['hunk', 'del', 'add']);
  });
});

describe('DIFF_LINE_TONE', () => {
  it('colours additions and removals with theme tokens and leaves headers/context plain', () => {
    expect(DIFF_LINE_TONE.add.row).toContain('bg-positive-soft');
    expect(DIFF_LINE_TONE.del.row).toContain('bg-energy-soft');
    expect(DIFF_LINE_TONE.hunk.row).toContain('bg-accent-tint');
    expect(DIFF_LINE_TONE['file-header'].row).not.toMatch(/\bbg-/);
    expect(DIFF_LINE_TONE.context.row).not.toMatch(/\bbg-/);
  });

  it('uses only full class names Tailwind can see (no opacity modifiers on var() colours)', () => {
    for (const tone of Object.values(DIFF_LINE_TONE)) {
      for (const cls of Object.values(tone)) expect(cls).not.toMatch(/\//);
    }
  });
});
