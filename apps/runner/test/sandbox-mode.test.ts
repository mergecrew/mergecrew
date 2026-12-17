import { describe, expect, it } from 'vitest';
import {
  sandboxModeError,
  UNSANDBOXED_OPT_IN_ENV,
  unsandboxedProductionOptIn,
} from '../src/sandbox-mode.js';

describe('sandboxModeError', () => {
  it('allows the default (docker) driver in production', () => {
    for (const RUNNER_SANDBOX of [undefined, '', 'docker', ' Docker ']) {
      expect(sandboxModeError({ NODE_ENV: 'production', RUNNER_SANDBOX })).toBeNull();
    }
  });

  it('refuses the kubernetes and fargate drivers in every environment', () => {
    for (const NODE_ENV of [undefined, 'development', 'production']) {
      for (const RUNNER_SANDBOX of ['kubernetes', 'k8s', 'fargate']) {
        const err = sandboxModeError({ NODE_ENV, RUNNER_SANDBOX, [UNSANDBOXED_OPT_IN_ENV]: '1' });
        expect(err).toMatch(
          /not supported yet: the sandbox doesn't receive the repository checkout/,
        );
      }
    }
  });

  it('refuses process mode in production', () => {
    for (const RUNNER_SANDBOX of ['process', 'PROCESS', ' process ']) {
      const err = sandboxModeError({ NODE_ENV: 'production', RUNNER_SANDBOX });
      expect(err).toMatch(/local development only/);
      expect(err).toContain(UNSANDBOXED_OPT_IN_ENV);
    }
  });

  it('allows process mode outside production', () => {
    for (const NODE_ENV of [undefined, '', 'development', 'test']) {
      expect(sandboxModeError({ NODE_ENV, RUNNER_SANDBOX: 'process' })).toBeNull();
    }
  });

  it('accepts only the exact opt-in value', () => {
    const base = { NODE_ENV: 'production', RUNNER_SANDBOX: 'process' };
    expect(sandboxModeError({ ...base, [UNSANDBOXED_OPT_IN_ENV]: '1' })).toBeNull();
    expect(unsandboxedProductionOptIn({ ...base, [UNSANDBOXED_OPT_IN_ENV]: '1' })).toBe(true);
    for (const v of ['', '0', 'true', 'yes']) {
      expect(sandboxModeError({ ...base, [UNSANDBOXED_OPT_IN_ENV]: v })).not.toBeNull();
      expect(unsandboxedProductionOptIn({ ...base, [UNSANDBOXED_OPT_IN_ENV]: v })).toBe(false);
    }
  });
});
