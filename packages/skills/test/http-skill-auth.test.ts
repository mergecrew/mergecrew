/**
 * `authRef` on a custom skill parses, but auth for custom skills isn't
 * supported yet: the call fails with a clear tool error instead of
 * reaching the endpoint without the credentials it expects.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHttpSkill } from '../src/index.js';
import { makeSandbox } from './harness.js';

describe('custom HTTP skill auth', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses a skill that sets authRef without sending anything', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const skill = buildHttpSkill('acme.lookup', {
      description: 'Look something up',
      inputSchema: {},
      endpoint: 'https://example.com/hook',
      authRef: 'ACME_TOKEN',
      sideEffectClass: 'read',
    });
    const { ctx, cleanup } = await makeSandbox();
    try {
      await expect(skill.execute({ q: 'x' }, ctx)).rejects.toThrow(
        /custom skill "acme\.lookup" was not called: auth for custom skills isn't supported yet/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });
});
