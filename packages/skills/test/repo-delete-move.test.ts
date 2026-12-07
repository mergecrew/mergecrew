/**
 * repo.delete_file and repo.move_file: files only, workspace-confined,
 * git metadata denied, clear errors for missing paths, and the commit
 * skill records deletions and renames.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitCommitAll } from '@mergecrew/adapters-vcs';
import { repoSkills } from '../src/stock/repo.js';

const skill = (name: string) => repoSkills.find((s) => s.name === name)!;
let root: string;
let ws: string;

const gitEnv = () => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: root,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@x.y',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@x.y',
});
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: ws, env: gitEnv(), encoding: 'utf8' }).trim();

const ctx = () =>
  ({
    workspacePath: ws,
    runId: 'run-1',
    organizationId: 'org-1',
    adapters: { vcs: { commit: (w: string, o: any) => gitCommitAll(w, o) } },
  }) as any;
const run = (name: string, input: unknown) => skill(name).execute(input, ctx());
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err as Error & { details?: { code?: string } };
  }
  throw new Error('expected the call to fail');
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'mc-delmove-'));
  ws = path.join(root, 'ws');
  await mkdir(path.join(ws, 'src'), { recursive: true });
  await writeFile(path.join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(ws, 'src', 'tmpprobe.test.ts'), "it.skip('scratch', () => {});\n");
  await writeFile(path.join(ws, 'zzsweep.out.txt'), 'probe output\n');
  await writeFile(path.join(ws, '.env'), 'SECRET=1\n');
  execFileSync('git', ['init', '-q', '-b', 'main', ws], { env: gitEnv() });
  // An https origin: safe-git refuses repos without a vetted remote.
  git('remote', 'add', 'origin', 'https://github.com/o/r.git');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('repo.delete_file', () => {
  it('deletes one file', async () => {
    const r = await run('repo.delete_file', { path: 'src/tmpprobe.test.ts' });
    expect(r.output).toEqual({ deleted: ['src/tmpprobe.test.ts'] });
    expect(r.brief).toBe('deleted src/tmpprobe.test.ts');
    expect(existsSync(path.join(ws, 'src', 'tmpprobe.test.ts'))).toBe(false);
    expect(existsSync(path.join(ws, 'src', 'a.ts'))).toBe(true);
  });

  it('deletes several files in one call', async () => {
    const r = await run('repo.delete_file', {
      paths: ['src/tmpprobe.test.ts', './zzsweep.out.txt'],
    });
    expect(r.output).toEqual({ deleted: ['src/tmpprobe.test.ts', 'zzsweep.out.txt'] });
    expect(r.brief).toBe('deleted 2 files');
    expect(existsSync(path.join(ws, 'zzsweep.out.txt'))).toBe(false);
  });

  it('errors on a missing file, naming the nearest folder, and deletes nothing', async () => {
    const err = await errorOf(
      run('repo.delete_file', { paths: ['src/tmpprobe.test.ts', 'src/nope.ts'] }),
    );
    expect(err.message).toMatch(/^repo\.delete_file: /);
    expect(err.message).toContain('src/nope.ts');
    expect(err.details?.code).toBe('not_found');
    // Checked before deleting: the valid path is still there.
    expect(existsSync(path.join(ws, 'src', 'tmpprobe.test.ts'))).toBe(true);
  });

  it('refuses folders', async () => {
    const err = await errorOf(run('repo.delete_file', { path: 'src' }));
    expect(err.message).toMatch(/src is a folder/);
    expect(err.details?.code).toBe('is_dir');
    expect(existsSync(path.join(ws, 'src', 'a.ts'))).toBe(true);
  });

  it('refuses paths outside the workspace and git metadata', async () => {
    await writeFile(path.join(root, 'outside.txt'), 'x');
    expect((await errorOf(run('repo.delete_file', { path: '../outside.txt' }))).message).toMatch(
      /escapes workspace/,
    );
    expect(
      (await errorOf(run('repo.delete_file', { path: path.join(root, 'outside.txt') }))).message,
    ).toMatch(/absolute paths/);
    expect((await errorOf(run('repo.delete_file', { path: '.git/HEAD' }))).message).toMatch(
      /git metadata/,
    );
    expect(existsSync(path.join(root, 'outside.txt'))).toBe(true);
    expect(existsSync(path.join(ws, '.git', 'HEAD'))).toBe(true);
  });

  it('removes a symlink itself, never what it points to', async () => {
    await writeFile(path.join(root, 'target.txt'), 'keep me');
    await symlink(path.join(root, 'target.txt'), path.join(ws, 'link.txt'));
    await run('repo.delete_file', { path: 'link.txt' });
    expect(existsSync(path.join(ws, 'link.txt'))).toBe(false);
    expect(await readFile(path.join(root, 'target.txt'), 'utf8')).toBe('keep me');
  });

  it('needs a path', async () => {
    expect((await errorOf(run('repo.delete_file', {}))).message).toMatch(/give `path` or `paths`/);
  });
});

describe('repo.move_file', () => {
  it('moves a file, creating the destination folders', async () => {
    const r = await run('repo.move_file', { from: 'src/a.ts', to: 'lib/util/a.ts' });
    expect(r.output).toEqual({ from: 'src/a.ts', to: 'lib/util/a.ts' });
    expect(existsSync(path.join(ws, 'src', 'a.ts'))).toBe(false);
    expect(await readFile(path.join(ws, 'lib', 'util', 'a.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );
  });

  it('refuses to overwrite an existing file', async () => {
    const err = await errorOf(run('repo.move_file', { from: 'src/a.ts', to: 'zzsweep.out.txt' }));
    expect(err.message).toMatch(/destination already exists/);
    expect(await readFile(path.join(ws, 'zzsweep.out.txt'), 'utf8')).toBe('probe output\n');
    expect(existsSync(path.join(ws, 'src', 'a.ts'))).toBe(true);
  });

  it('errors on a missing source', async () => {
    const err = await errorOf(run('repo.move_file', { from: 'src/nope.ts', to: 'src/b.ts' }));
    expect(err.message).toMatch(/^repo\.move_file: /);
    expect(err.details?.code).toBe('not_found');
  });

  it('refuses folders, escapes and git metadata', async () => {
    expect((await errorOf(run('repo.move_file', { from: 'src', to: 'lib' }))).details?.code).toBe(
      'is_dir',
    );
    expect(
      (await errorOf(run('repo.move_file', { from: 'src/a.ts', to: '../a.ts' }))).message,
    ).toMatch(/escapes workspace/);
    expect(
      (await errorOf(run('repo.move_file', { from: 'src/a.ts', to: '.git/hooks/pre-commit' })))
        .message,
    ).toMatch(/git metadata/);
    expect(existsSync(path.join(ws, 'src', 'a.ts'))).toBe(true);
    expect(existsSync(path.join(root, 'a.ts'))).toBe(false);
  });
});

describe('repo.git.commit records deletions and renames', () => {
  it('commits a deleted file and a renamed file', async () => {
    await run('repo.delete_file', { paths: ['src/tmpprobe.test.ts', 'zzsweep.out.txt'] });
    await run('repo.move_file', { from: 'src/a.ts', to: 'src/b.ts' });
    const r = await run('repo.git.commit', { message: 'chore: tidy up' });
    expect((r.output as { branch: string }).branch).toBe('mergecrew/run-1');
    const status = git('show', '--name-status', '--find-renames', '--format=', 'HEAD')
      .split('\n')
      .sort();
    expect(status).toEqual([
      'D\tsrc/tmpprobe.test.ts',
      'D\tzzsweep.out.txt',
      'R100\tsrc/a.ts\tsrc/b.ts',
    ]);
    expect(git('status', '--porcelain')).toBe('');
  });
});
