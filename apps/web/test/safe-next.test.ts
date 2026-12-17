import { describe, expect, it } from 'vitest';
import { LOGIN_NEXT_COOKIE, safeNextPath } from '../src/lib/safe-next';
import { loginCookieWrites, loginNextCookieWrite, postLoginPath } from '../src/lib/login-cookies';

const user = { id: 'u1', email: 'u@example.com', name: null };

describe('safeNextPath (#873)', () => {
  it('keeps same-origin paths, with their query and fragment', () => {
    expect(safeNextPath('/orgs/acme/projects/web/install-github?from=wizard')).toBe(
      '/orgs/acme/projects/web/install-github?from=wizard',
    );
    expect(safeNextPath('/orgs/acme/github-install/complete?grant=a.b')).toBe(
      '/orgs/acme/github-install/complete?grant=a.b',
    );
    expect(safeNextPath('/orgs/acme/settings#llm')).toBe('/orgs/acme/settings#llm');
    expect(safeNextPath(['/orgs/acme', '/other'])).toBe('/orgs/acme');
  });

  it('refuses absolute, protocol-relative and backslash URLs', () => {
    for (const bad of [
      'https://evil.example/',
      'http:/evil.example',
      'javascript:alert(1)',
      '//evil.example/x',
      '/\\evil.example',
      '\\\\evil.example',
      '/\t/evil.example',
      '/ /evil.example',
      'orgs/acme',
      '',
      '/x'.repeat(2000),
    ]) {
      expect(safeNextPath(bad), bad).toBeNull();
    }
    expect(safeNextPath(undefined)).toBeNull();
    expect(safeNextPath(42)).toBeNull();
  });

  it('refuses the sign-in pages, which would loop', () => {
    expect(safeNextPath('/login')).toBeNull();
    expect(safeNextPath('/login/mfa')).toBeNull();
    expect(safeNextPath('/api/auth/magic-link?token=x')).toBeNull();
    expect(safeNextPath('/loginhelp')).toBe('/loginhelp');
  });
});

describe('sign-in returns to next (#873)', () => {
  it('a full login goes to a safe next, else /', () => {
    expect(postLoginPath({ token: 'jwt', user }, '/orgs/acme/onboarding')).toBe(
      '/orgs/acme/onboarding',
    );
    expect(postLoginPath({ token: 'jwt', user }, '//evil.example')).toBe('/');
    expect(postLoginPath({ token: 'jwt', user }, undefined)).toBe('/');
  });

  it('MFA comes first, and keeps next for after the challenge', () => {
    const r = { mfaRequired: true as const, mfaToken: 'pre', user };
    expect(postLoginPath(r, '/orgs/acme')).toBe('/login/mfa');
    expect(loginCookieWrites(r, true).map((w) => w.name)).not.toContain(LOGIN_NEXT_COOKIE);
    // A full session clears it.
    const full = loginCookieWrites({ token: 'jwt', user }, true).find(
      (w) => w.name === LOGIN_NEXT_COOKIE,
    );
    expect(full?.opts.maxAge).toBe(0);
  });

  it('remembers only a safe next', () => {
    expect(loginNextCookieWrite('/orgs/acme', true, 900)).toMatchObject({
      name: LOGIN_NEXT_COOKIE,
      value: '/orgs/acme',
      opts: { maxAge: 900, httpOnly: true, secure: true },
    });
    expect(loginNextCookieWrite('https://evil.example', true, 900)).toMatchObject({
      value: '',
      opts: { maxAge: 0 },
    });
  });
});
