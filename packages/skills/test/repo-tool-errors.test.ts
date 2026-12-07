import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ValidationError } from '@mergecrew/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoSkills } from '../src/stock/repo.js';
import { compileSearchRegex } from '../src/stock/repo-hints.js';

/**
 * The repo tools' failure modes that agents used to retry blindly: each
 * one either succeeds now or returns an error that says what to do next.
 */

const skill = (name: string) => repoSkills.find((s) => s.name === name)!;
let ws: string;
const ctx = () => ({ workspacePath: ws }) as any;
const run = (name: string, input: unknown) => skill(name).execute(input as any, ctx()) as Promise<any>;
const errorOf = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the call to fail');
};

beforeEach(async () => {
  ws = await mkdtemp(path.join(tmpdir(), 'mc-tool-errors-'));
  await mkdir(path.join(ws, 'src', 'components'), { recursive: true });
  await mkdir(path.join(ws, 'src', 'empty'), { recursive: true });
  await writeFile(path.join(ws, 'src', 'components', 'Button.tsx'), 'export const Button = 1;\n');
  await writeFile(path.join(ws, 'src', 'index.ts'), 'export * from "./components/Button";\n');
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe('repo.list_paths on empty or missing folders', () => {
  it('returns an empty listing with a note for an empty folder', async () => {
    const r = await run('repo.list_paths', { dir: 'src/empty' });
    expect(r.output.paths).toEqual([]);
    expect(r.output.exists).toBe(true);
    expect(r.output.note).toMatch(/src\/empty exists but has no files/);
  });

  it('returns not-found with the nearest existing folder and its entries for a missing folder', async () => {
    const r = await run('repo.list_paths', { dir: 'src/compnents/forms' });
    expect(r.output.paths).toEqual([]);
    expect(r.output.exists).toBe(false);
    expect(r.output.note).toContain('src/compnents/forms does not exist');
    expect(r.output.note).toContain('Nearest existing folder: src,');
    // The closest name comes first.
    expect(r.output.note).toMatch(/contains: components\//);
    expect(r.output.note).not.toContain(ws);
  });

  it('says a file is a file instead of failing', async () => {
    const r = await run('repo.list_paths', { dir: 'src/index.ts' });
    expect(r.output.paths).toEqual([]);
    expect(r.output.note).toMatch(/is a file, not a folder/);
  });

  it('flags a truncated listing', async () => {
    const r = await run('repo.list_paths', { max: 1 });
    expect(r.output.paths).toHaveLength(1);
    expect(r.output.truncated).toBe(true);
    expect(r.output.note).toMatch(/Stopped at 1 paths/);
  });

  it('still refuses paths outside the workspace', async () => {
    await expect(run('repo.list_paths', { dir: '../elsewhere' })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('repo.read_file on a missing path', () => {
  it('names the nearest folder and same-named files elsewhere, without host paths', async () => {
    const err = await errorOf(run('repo.read_file', { path: 'src/Button.tsx' }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain('src/Button.tsx does not exist');
    expect(err.message).toContain('Nearest existing folder: src,');
    expect(err.message).toContain('Files with that name elsewhere: src/components/Button.tsx');
    expect(err.message).not.toContain(ws);
  });
});

describe('repo.search regex handling', () => {
  beforeEach(async () => {
    await writeFile(path.join(ws, 'notes.txt'), 'Hello World\nhello again\nfn(x)\n');
  });

  it('accepts a leading (?i) as the case-insensitive flag', async () => {
    const r = await run('repo.search', { query: '(?i)hello', regex: true });
    expect(r.output.matches.map((m: any) => m.line)).toEqual([1, 2]);
  });

  it('accepts combined and repeated leading flags', () => {
    expect(compileSearchRegex('(?im)a').flags).toBe('im');
    expect(compileSearchRegex('(?s)(?i)a.b').flags).toBe('is');
    expect(compileSearchRegex('(?P<word>\\w+)').source).toBe('(?<word>\\w+)');
  });

  it('is case-sensitive in regex mode unless ignore_case is set', async () => {
    const strict = await run('repo.search', { query: 'hello', regex: true });
    expect(strict.output.matches.map((m: any) => m.line)).toEqual([2]);
    const loose = await run('repo.search', { query: 'hello', regex: true, ignore_case: true });
    expect(loose.output.matches.map((m: any) => m.line)).toEqual([1, 2]);
  });

  it('rejects unsupported or misplaced inline flags with the fix', () => {
    expect(() => compileSearchRegex('(?x)a b')).toThrow(/\(\?x\) is not supported.*ignore_case/);
    expect(() => compileSearchRegex('foo(?i)bar')).toThrow(/only works at the very start/);
  });

  it('explains invalid patterns and how to fix them', async () => {
    const err = await errorOf(run('repo.search', { query: 'fn(x', regex: true }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toMatch(/invalid regex \(Unterminated group\)/);
    expect(err.message).toMatch(/Escape literal parentheses/);
    expect(err.message).toMatch(/regex: false/);
    expect(() => compileSearchRegex('*.ts')).toThrow(/nothing before it; escape it/);
    expect(() => compileSearchRegex('a++')).toThrow(/Possessive quantifiers/);
    expect(() => compileSearchRegex('[abc')).toThrow(/Escape a literal \[/);
  });

  it('notes when a zero-hit literal query looks like a regex', async () => {
    const r = await run('repo.search', { query: 'hel+o.*World' });
    expect(r.output.matches).toEqual([]);
    expect(r.output.note).toMatch(/set regex: true/);
  });

  it('keeps literal search case-insensitive by default', async () => {
    const r = await run('repo.search', { query: 'fn(x)' });
    expect(r.output.matches).toEqual([{ path: 'notes.txt', line: 3, preview: 'fn(x)' }]);
  });
});

describe('repo.edit_file errors', () => {
  const file = [
    'function a() {',
    '  return 1;',
    '}',
    '',
    'function b() {',
    '  return 1;',
    '}',
    '',
  ].join('\n');

  beforeEach(async () => {
    await writeFile(path.join(ws, 'f.ts'), file);
  });

  it('lists every match with line numbers and context when old_string is ambiguous', async () => {
    const err = await errorOf(run('repo.edit_file', { path: 'f.ts', old_string: '  return 1;', new_string: '  return 2;' }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain('matches 2 places in f.ts (starting at lines 2, 6)');
    expect(err.message).toContain('replace_all: true');
    expect(err.message).toContain('surrounding lines');
    expect(err.message).toContain('  1 | function a() {');
    expect(err.message).toContain('> 2 |   return 1;');
    expect(err.message).toContain('  5 | function b() {');
    expect(await readFile(path.join(ws, 'f.ts'), 'utf8')).toBe(file);
  });

  it('points at whitespace-only differences', async () => {
    const err = await errorOf(
      run('repo.edit_file', { path: 'f.ts', old_string: 'function b() {\n    return 1;', new_string: 'x' }),
    );
    expect(err.message).toMatch(/not found in f\.ts/);
    expect(err.message).toMatch(/lines 5-6 only if whitespace is ignored/);
    expect(err.message).toContain('> 6 |   return 1;');
  });

  it('shows the closest lines when nothing matches', async () => {
    const err = await errorOf(run('repo.edit_file', { path: 'f.ts', old_string: 'function bb() {\n  return 3;', new_string: 'x' }));
    expect(err.message).toMatch(/not found in f\.ts, so nothing was changed/);
    expect(err.message).toMatch(/Closest lines/);
    expect(err.message).toContain('> 5 | function b() {');
  });

  it('matches LF old_string against a CRLF file and keeps CRLF', async () => {
    await writeFile(path.join(ws, 'w.ts'), 'a\r\nb\r\nc\r\n');
    await run('repo.edit_file', { path: 'w.ts', old_string: 'a\nb', new_string: 'a\nB\nb' });
    expect(await readFile(path.join(ws, 'w.ts'), 'utf8')).toBe('a\r\nB\r\nb\r\nc\r\n');
  });

  it('keeps CRLF when a single-line old_string adds lines to a CRLF file', async () => {
    await writeFile(path.join(ws, 'rows.csv'), 'id,name\r\nwire-12-3,a\r\nwire-2awg,b\r\n');
    await run('repo.edit_file', {
      path: 'rows.csv',
      old_string: 'wire-12-3,a',
      new_string: 'wire-12-3,a\nwire-10-3,c',
    });
    expect(await readFile(path.join(ws, 'rows.csv'), 'utf8')).toBe(
      'id,name\r\nwire-12-3,a\r\nwire-10-3,c\r\nwire-2awg,b\r\n',
    );
  });

  it('leaves an LF file alone', async () => {
    await writeFile(path.join(ws, 'lf.ts'), 'a\nb\n');
    await run('repo.edit_file', { path: 'lf.ts', old_string: 'a', new_string: 'a\nA' });
    expect(await readFile(path.join(ws, 'lf.ts'), 'utf8')).toBe('a\nA\nb\n');
  });

  it('write_file keeps an existing CRLF file CRLF and writes new files as given', async () => {
    await writeFile(path.join(ws, 'old.csv'), 'a\r\nb\r\n');
    await run('repo.write_file', { path: 'old.csv', content: 'a\nb\nc\n' });
    expect(await readFile(path.join(ws, 'old.csv'), 'utf8')).toBe('a\r\nb\r\nc\r\n');
    await run('repo.write_file', { path: 'new.csv', content: 'x\ny\n' });
    expect(await readFile(path.join(ws, 'new.csv'), 'utf8')).toBe('x\ny\n');
  });

  it('reports a missing file with the nearest folder', async () => {
    const err = await errorOf(run('repo.edit_file', { path: 'src/nope/x.ts', old_string: 'a', new_string: 'b' }));
    expect(err.message).toMatch(/src\/nope\/x\.ts does not exist\. Nearest existing folder: src,/);
  });
});

describe('tool descriptions state the behavior', () => {
  it('describe the recovery paths', () => {
    expect(skill('repo.list_paths').description).toMatch(/missing or empty folder/);
    expect(skill('repo.search').description).toMatch(/\(\?i\)/);
    expect(skill('repo.search').description).toMatch(/ignore_case/);
    expect(skill('repo.edit_file').description).toMatch(/replace_all: true/);
    expect(skill('repo.edit_file').description).toMatch(/line numbers/);
  });
});
