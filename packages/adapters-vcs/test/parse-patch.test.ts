import { describe, expect, it } from 'vitest';
import { splitGitPatch, unquoteGitPath } from '../src/parse-patch.js';

const PATCH = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  'index 1111111..2222222 100644',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1,2 +1,3 @@',
  ' on: push',
  '-jobs: {}',
  '+jobs:',
  '+  test: {}',
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,2 @@',
  '+export const a = 1;',
  '+--- not a header, an added line',
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/a.md b/docs/a.md',
  'similarity index 100%',
  'rename from a.md',
  'rename to docs/a.md',
  'diff --git a/logo.png b/logo.png',
  'new file mode 100644',
  'index 0000000..5555555',
  'GIT binary patch',
  'literal 4',
  'LcmZQzWMT#Y01f~L',
  '',
  'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
  '--- "a/caf\\303\\251.txt"',
  '+++ "b/caf\\303\\251.txt"',
  '@@ -1 +1 @@',
  '-a',
  '+b',
  '',
].join('\n');

describe('splitGitPatch', () => {
  it('splits a multi-file git patch into files with status, counts and hunks', () => {
    const files = splitGitPatch(PATCH);
    expect(
      files.map((f) => [f.path, f.oldPath, f.status, f.additions, f.deletions, f.binary]),
    ).toEqual([
      ['.github/workflows/ci.yml', null, 'modified', 2, 1, false],
      ['src/new.ts', null, 'added', 2, 0, false],
      ['old.txt', null, 'removed', 0, 1, false],
      ['docs/a.md', 'a.md', 'renamed', 0, 0, false],
      ['logo.png', null, 'added', 0, 0, true],
      ['café.txt', null, 'modified', 1, 1, false],
    ]);
    expect(files[0]!.hunks[0]!.lines.map((l) => l.type)).toEqual(['context', 'del', 'add', 'add']);
    expect(files[1]!.hunks[0]!.lines[1]!.content).toBe('--- not a header, an added line');
    expect(files[4]!.hunks).toEqual([]);
  });

  it('returns nothing for empty input', () => {
    expect(splitGitPatch('')).toEqual([]);
    expect(splitGitPatch(null)).toEqual([]);
    expect(splitGitPatch('not a patch')).toEqual([]);
  });
});

describe('unquoteGitPath', () => {
  it('decodes git C-style quoting and leaves plain paths alone', () => {
    expect(unquoteGitPath('"a/tab\\there"')).toBe('a/tab\there');
    expect(unquoteGitPath('"q\\"uote"')).toBe('q"uote');
    expect(unquoteGitPath('plain/path.ts')).toBe('plain/path.ts');
  });
});
