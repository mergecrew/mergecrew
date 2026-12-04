import { describe, expect, it } from 'vitest';
import { oneTimeSecretCookieOpts } from '../src/lib/one-time-cookie';

describe('one-time secret cookie', () => {
  it('is httpOnly, page-scoped, short-lived and never sent cross-site', () => {
    expect(
      oneTimeSecretCookieOpts('/orgs/acme/settings/api-keys', {
        WEB_BASE_URL: 'https://mc.example.com',
      }),
    ).toEqual({
      maxAge: 60,
      path: '/orgs/acme/settings/api-keys',
      httpOnly: true,
      sameSite: 'strict',
      secure: true,
    });
  });

  it('is Secure whenever the site is https, or in production when the origin is unknown', () => {
    expect(oneTimeSecretCookieOpts('/p', { WEB_BASE_URL: 'http://localhost:3000' }).secure).toBe(
      false,
    );
    expect(oneTimeSecretCookieOpts('/p', { NODE_ENV: 'production' }).secure).toBe(true);
  });
});
