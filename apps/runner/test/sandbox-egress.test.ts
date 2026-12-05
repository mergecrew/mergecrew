import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registriesEnabled, sandboxEgressRequest } from '../src/sandbox-egress.js';

const node = async () => ({ language: 'node' as const, packageManager: 'npm' as const });
const yarn = async () => ({ language: 'node' as const, packageManager: 'yarn' as const });

describe('sandboxEgressRequest', () => {
  it('no egress block: the stack registries only', async () => {
    expect(await sandboxEgressRequest(undefined, '/w', node)).toEqual({
      allow: null,
      defaultHosts: ['registry.npmjs.org'],
    });
    expect((await sandboxEgressRequest(undefined, '/w', yarn)).defaultHosts).toEqual([
      'registry.npmjs.org',
      'registry.yarnpkg.com',
      'repo.yarnpkg.com',
    ]);
  });

  it('allow adds hosts; registries stay unless turned off', async () => {
    expect(await sandboxEgressRequest({ allow: ['api.github.com'] }, '/w', node)).toEqual({
      allow: ['api.github.com'],
      defaultHosts: ['registry.npmjs.org'],
    });
    expect(
      await sandboxEgressRequest({ allow: ['api.github.com'], registries: true }, '/w', node),
    ).toEqual({
      allow: ['api.github.com'],
      defaultHosts: ['registry.npmjs.org'],
    });
  });

  it('registries: false with an empty allow means no hosts (--network none)', async () => {
    let detected = false;
    const r = await sandboxEgressRequest({ allow: [], registries: false }, '/w', async () => {
      detected = true;
      return { language: 'node', packageManager: 'npm' };
    });
    expect(r).toEqual({ allow: [], defaultHosts: [] });
    expect(detected).toBe(false);
  });

  it('an unknown stack or a detection error gives no registries', async () => {
    expect(
      (
        await sandboxEgressRequest(undefined, '/w', async () => ({
          language: 'unknown',
          packageManager: 'none',
        }))
      ).defaultHosts,
    ).toEqual([]);
    expect(
      (
        await sandboxEgressRequest(undefined, '/w', async () => {
          throw new Error('EACCES');
        })
      ).defaultHosts,
    ).toEqual([]);
  });

  it('detects the stack from the checkout by default', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-egress-'));
    try {
      await fs.writeFile(path.join(dir, 'pyproject.toml'), '[project]\nname = "x"\n');
      expect((await sandboxEgressRequest(undefined, dir)).defaultHosts).toEqual([
        'pypi.org',
        'files.pythonhosted.org',
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('registriesEnabled: only an explicit false opts out', () => {
    expect(registriesEnabled(undefined)).toBe(true);
    expect(registriesEnabled({ allow: [] })).toBe(true);
    expect(registriesEnabled({ allow: [], registries: false })).toBe(false);
  });
});
