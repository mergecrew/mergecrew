import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoSkills } from '../src/stock/repo.js';

const skill = (name: string) => repoSkills.find((s) => s.name === name)!;
let ws: string;
const ctx = () => ({ workspacePath: ws }) as any;

beforeEach(async () => {
  ws = await mkdtemp(path.join(tmpdir(), 'mc-edit-'));
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe('repo.read_file paging', () => {
  it('returns a line range and says how many lines the file has', async () => {
    await writeFile(path.join(ws, 'big.ts'), Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n'));
    const first = await skill('repo.read_file').execute({ path: 'big.ts' }, ctx());
    expect(first.output).toMatchObject({ startLine: 1, endLine: 800, totalLines: 1000 });
    expect(first.brief).toContain('offset 801');
    const rest = await skill('repo.read_file').execute({ path: 'big.ts', offset: 801, limit: 500 }, ctx());
    expect(rest.output).toMatchObject({ startLine: 801, endLine: 1000 });
    expect((rest.output as any).content.split('\n')[0]).toBe('line 801');
  });
});

describe('repo.edit_file', () => {
  beforeEach(async () => {
    await writeFile(path.join(ws, 'a.ts'), 'const a = 1;\nconst b = 2;\nconst c = 2;\n');
  });

  it('replaces a unique string and leaves the rest of the file intact', async () => {
    await skill('repo.edit_file').execute({ path: 'a.ts', old_string: 'const a = 1;', new_string: 'const a = 10;' }, ctx());
    expect(await readFile(path.join(ws, 'a.ts'), 'utf8')).toBe('const a = 10;\nconst b = 2;\nconst c = 2;\n');
  });

  it('refuses an ambiguous match unless replace_all is set', async () => {
    await expect(
      skill('repo.edit_file').execute({ path: 'a.ts', old_string: '= 2;', new_string: '= 3;' }, ctx()),
    ).rejects.toThrow(/matches 2 places/);
    await skill('repo.edit_file').execute({ path: 'a.ts', old_string: '= 2;', new_string: '= 3;', replace_all: true }, ctx());
    expect(await readFile(path.join(ws, 'a.ts'), 'utf8')).toBe('const a = 1;\nconst b = 3;\nconst c = 3;\n');
  });

  it('reports a missing string and keeps $ patterns literal', async () => {
    await expect(
      skill('repo.edit_file').execute({ path: 'a.ts', old_string: 'nope', new_string: 'x' }, ctx()),
    ).rejects.toThrow(/not found/);
    await skill('repo.edit_file').execute({ path: 'a.ts', old_string: 'const a = 1;', new_string: "const a = '$&';" }, ctx());
    expect(await readFile(path.join(ws, 'a.ts'), 'utf8')).toContain("const a = '$&';");
  });
});
