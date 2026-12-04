import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENV_FILE_VAR, loadEnvHandoff } from '../src/boot-env.js';

function handoff(contents: string): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'mergecrew-env-'));
  const file = path.join(dir, 'env.json');
  writeFileSync(file, contents, { mode: 0o600 });
  return { dir, file };
}

describe('loadEnvHandoff', () => {
  it('is a no-op without the handoff variable', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin' };
    expect(loadEnvHandoff(env)).toEqual({ loaded: 0, file: null });
    expect(env).toEqual({ PATH: '/bin' });
  });

  it('loads the file into env, keeps existing keys, and deletes the file and its directory', () => {
    const { dir, file } = handoff(
      JSON.stringify({
        SECRET_A: 'a',
        NODE_ENV: 'from-file',
        MULTI: 'line1\nline2',
        [ENV_FILE_VAR]: 'x',
        N: 3,
      }),
    );
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', [ENV_FILE_VAR]: file };
    const r = loadEnvHandoff(env);
    expect(r).toEqual({ loaded: 2, file });
    expect(env.SECRET_A).toBe('a');
    expect(env.MULTI).toBe('line1\nline2');
    expect(env.NODE_ENV).toBe('production');
    expect(env.N).toBeUndefined();
    expect(env[ENV_FILE_VAR]).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it('throws on a malformed file but still deletes it', () => {
    const { file } = handoff('["not","an","object"]');
    expect(() => loadEnvHandoff({ [ENV_FILE_VAR]: file })).toThrow(/JSON object/);
    expect(existsSync(file)).toBe(false);
  });

  it('throws when the named file is missing', () => {
    expect(() => loadEnvHandoff({ [ENV_FILE_VAR]: '/nonexistent/mergecrew-env.json' })).toThrow();
  });
});
