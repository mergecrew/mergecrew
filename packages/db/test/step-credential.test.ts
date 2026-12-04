import { describe, expect, it } from 'vitest';
import {
  STEP_CREDENTIAL_TTL_MS,
  mintStepCredential,
  signStepCredential,
  stepCredentialKey,
  verifyStepCredential,
} from '../src/step-credential.js';

const KEY = Buffer.from('k'.repeat(40));
const NOW = 1_800_000_000_000;
const claims = { stepId: 's1', organizationId: 'o1', projectId: 'p1', expiresAt: NOW + 60_000 };

describe('step credentials', () => {
  it('round-trips claims', () => {
    const t = signStepCredential(claims, KEY);
    expect(t.startsWith('mcs1.')).toBe(true);
    expect(verifyStepCredential(t, KEY, NOW)).toEqual(claims);
  });

  it('rejects a wrong key, tampered claims, expiry and far-future expiry', () => {
    const t = signStepCredential(claims, KEY);
    expect(() => verifyStepCredential(t, Buffer.from('x'.repeat(40)), NOW)).toThrow(/signature/);
    const [prefix, body, sig] = t.split('.');
    const forged = Buffer.from(
      JSON.stringify({ s: 's1', o: 'other-org', p: 'p1', e: NOW + 60_000 }),
    ).toString('base64url');
    expect(() => verifyStepCredential(`${prefix}.${forged}.${sig}`, KEY, NOW)).toThrow(/signature/);
    expect(() => verifyStepCredential(`${prefix}.${body}`, KEY, NOW)).toThrow(/malformed/);
    expect(() => verifyStepCredential(t, KEY, NOW + 61_000)).toThrow(/expired/);
    const far = signStepCredential(
      { ...claims, expiresAt: NOW + STEP_CREDENTIAL_TTL_MS * 10 },
      KEY,
    );
    expect(() => verifyStepCredential(far, KEY, NOW)).toThrow(/future/);
    expect(() => verifyStepCredential('mca_org_abc', KEY, NOW)).toThrow(/not a step credential/);
  });

  it('mints only when the key is configured, and refuses a short key', () => {
    expect(
      mintStepCredential({ stepId: 's', organizationId: 'o', projectId: 'p' }, {}),
    ).toBeUndefined();
    const env = { MERGECREW_STEP_CREDENTIAL_KEY: 'z'.repeat(32) };
    const t = mintStepCredential({ stepId: 's', organizationId: 'o', projectId: 'p' }, env, NOW)!;
    expect(verifyStepCredential(t, stepCredentialKey(env)!, NOW)).toMatchObject({
      stepId: 's',
      expiresAt: NOW + STEP_CREDENTIAL_TTL_MS,
    });
    expect(() => stepCredentialKey({ MERGECREW_STEP_CREDENTIAL_KEY: 'short' })).toThrow(/32/);
  });
});
