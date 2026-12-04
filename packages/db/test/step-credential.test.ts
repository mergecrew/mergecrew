import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_STEP_MAX_MS,
  DEFAULT_REMOTE_STEP_MAX_MS,
  STEP_CREDENTIAL_MARGIN_MS,
  STEP_CREDENTIAL_MAX_TTL_MS,
  issueStepCredential,
  maxStepCredentialTtlMs,
  mintStepCredential,
  signStepCredential,
  stepCredentialKey,
  stepCredentialTtlMs,
  verifyStepCredential,
} from '../src/step-credential.js';

const KEY = Buffer.from('k'.repeat(40));
const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const claims = {
  stepId: 's1',
  organizationId: 'o1',
  projectId: 'p1',
  generation: 3,
  expiresAt: NOW + 60_000,
};

describe('step credentials', () => {
  it('round-trips claims, including the dispatch generation', () => {
    const t = signStepCredential(claims, KEY);
    expect(t.startsWith('mcs1.')).toBe(true);
    expect(verifyStepCredential(t, KEY, NOW)).toEqual(claims);
  });

  it('rejects a wrong key, tampered claims, expiry and far-future expiry', () => {
    const t = signStepCredential(claims, KEY);
    expect(() => verifyStepCredential(t, Buffer.from('x'.repeat(40)), NOW)).toThrow(/signature/);
    const [prefix, body, sig] = t.split('.');
    const forged = Buffer.from(
      JSON.stringify({ s: 's1', o: 'other-org', p: 'p1', g: 3, e: NOW + 60_000 }),
    ).toString('base64url');
    expect(() => verifyStepCredential(`${prefix}.${forged}.${sig}`, KEY, NOW)).toThrow(/signature/);
    const newerGen = Buffer.from(
      JSON.stringify({ s: 's1', o: 'o1', p: 'p1', g: 4, e: NOW + 60_000 }),
    ).toString('base64url');
    expect(() => verifyStepCredential(`${prefix}.${newerGen}.${sig}`, KEY, NOW)).toThrow(
      /signature/,
    );
    expect(() => verifyStepCredential(`${prefix}.${body}`, KEY, NOW)).toThrow(/malformed/);
    expect(() => verifyStepCredential(t, KEY, NOW + 61_000)).toThrow(/expired/);
    expect(() => verifyStepCredential('mca_org_abc', KEY, NOW)).toThrow(/not a step credential/);
  });

  it('refuses an expiry beyond the longest credential lifetime the settings allow', () => {
    const max = maxStepCredentialTtlMs({});
    const at = signStepCredential({ ...claims, expiresAt: NOW + max }, KEY);
    expect(verifyStepCredential(at, KEY, NOW, max).stepId).toBe('s1');
    const past = signStepCredential({ ...claims, expiresAt: NOW + max + 5 * 60_000 }, KEY);
    expect(() => verifyStepCredential(past, KEY, NOW, max)).toThrow(/future/);
    // The old 24 h lifetime is refused.
    const day = signStepCredential({ ...claims, expiresAt: NOW + 24 * HOUR }, KEY);
    expect(() => verifyStepCredential(day, KEY, NOW, max)).toThrow(/future/);
  });

  it('refuses a credential without a dispatch generation', () => {
    const body = (c: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(c)).toString('base64url');
    for (const c of [
      { s: 's1', o: 'o1', p: 'p1', e: NOW + 60_000 },
      { s: 's1', o: 'o1', p: 'p1', g: 0, e: NOW + 60_000 },
      { s: 's1', o: 'o1', p: 'p1', g: 1.5, e: NOW + 60_000 },
      { s: 's1', o: 'o1', p: 'p1', g: '2', e: NOW + 60_000 },
    ]) {
      // Signed with the right key, so only the claims are wrong.
      const b = body(c);
      const mac = createHmac('sha256', KEY).update(`mcs1.${b}`).digest('base64url');
      expect(() => verifyStepCredential(`mcs1.${b}.${mac}`, KEY, NOW)).toThrow(/malformed/);
    }
  });

  it('lives for the step’s max lifetime plus the margin, well under a day', () => {
    expect(stepCredentialTtlMs('local', {})).toBe(
      DEFAULT_LOCAL_STEP_MAX_MS + STEP_CREDENTIAL_MARGIN_MS,
    );
    expect(stepCredentialTtlMs('remote', {})).toBe(
      DEFAULT_REMOTE_STEP_MAX_MS + STEP_CREDENTIAL_MARGIN_MS,
    );
    expect(stepCredentialTtlMs('local', {})).toBe(6.5 * HOUR);
    expect(stepCredentialTtlMs('remote', {})).toBe(1.5 * HOUR);
    // Follows the operator's step bounds.
    expect(stepCredentialTtlMs('local', { RUNNER_SANDBOX_MAX_LIFETIME: '2h' })).toBe(2.5 * HOUR);
    expect(stepCredentialTtlMs('local', { RUNNER_SANDBOX_MAX_LIFETIME: '90m' })).toBe(2 * HOUR);
    expect(stepCredentialTtlMs('local', { RUNNER_SANDBOX_MAX_LIFETIME: '3600' })).toBe(1.5 * HOUR);
    expect(stepCredentialTtlMs('remote', { RUNNER_REMOTE_STEP_MAX_MS: String(2 * HOUR) })).toBe(
      2.5 * HOUR,
    );
    // Garbage falls back to the default; nothing exceeds the hard cap.
    expect(stepCredentialTtlMs('local', { RUNNER_SANDBOX_MAX_LIFETIME: 'soon' })).toBe(6.5 * HOUR);
    expect(stepCredentialTtlMs('local', { RUNNER_SANDBOX_MAX_LIFETIME: '48h' })).toBe(
      STEP_CREDENTIAL_MAX_TTL_MS,
    );
    expect(STEP_CREDENTIAL_MAX_TTL_MS).toBe(12 * HOUR);
    expect(maxStepCredentialTtlMs({})).toBe(6.5 * HOUR);
  });

  it('mints only when the key is configured, and refuses a short key', () => {
    const args = {
      stepId: 's',
      organizationId: 'o',
      projectId: 'p',
      generation: 1,
      executor: 'local' as const,
    };
    expect(mintStepCredential(args, {})).toBeUndefined();
    const env = { MERGECREW_STEP_CREDENTIAL_KEY: 'z'.repeat(32) };
    const t = mintStepCredential(args, env, NOW)!;
    expect(
      verifyStepCredential(t, stepCredentialKey(env)!, NOW, maxStepCredentialTtlMs(env)),
    ).toEqual({
      stepId: 's',
      organizationId: 'o',
      projectId: 'p',
      generation: 1,
      expiresAt: NOW + stepCredentialTtlMs('local', env),
    });
    const remote = mintStepCredential({ ...args, executor: 'remote' }, env, NOW)!;
    expect(verifyStepCredential(remote, stepCredentialKey(env)!, NOW).expiresAt).toBe(
      NOW + stepCredentialTtlMs('remote', env),
    );
    expect(() => stepCredentialKey({ MERGECREW_STEP_CREDENTIAL_KEY: 'short' })).toThrow(/32/);
  });

  it('issueStepCredential bumps the step’s generation and signs the new value', async () => {
    let generation = 4;
    const update = vi.fn(async (_args: unknown) => ({ credentialGeneration: ++generation }));
    const tx = { agentStep: { update } } as any;
    const env = { MERGECREW_STEP_CREDENTIAL_KEY: 'z'.repeat(32) };
    const args = { stepId: 's', organizationId: 'o', projectId: 'p', executor: 'local' as const };

    const first = (await issueStepCredential(tx, args, env, NOW))!;
    const second = (await issueStepCredential(tx, args, env, NOW))!;
    expect(update).toHaveBeenCalledWith({
      where: { id: 's' },
      data: { credentialGeneration: { increment: 1 } },
      select: { credentialGeneration: true },
    });
    const key = stepCredentialKey(env)!;
    expect(verifyStepCredential(first, key, NOW).generation).toBe(5);
    expect(verifyStepCredential(second, key, NOW).generation).toBe(6);

    // Without a key: no credential, but earlier ones are still revoked.
    expect(await issueStepCredential(tx, args, {}, NOW)).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(3);
  });
});
