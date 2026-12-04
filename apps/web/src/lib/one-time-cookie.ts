import { shouldUseSecureCookies } from './auth-cookies';

/** How long a just-issued secret stays readable for the next render. */
export const ONE_TIME_SECRET_MAX_AGE_S = 60;

/**
 * Attributes for the short-lived cookie that carries a just-issued secret
 * (API key, webhook secret, runner-agent token) from the server action to
 * the next render of the same page: httpOnly, scoped to that page, never
 * sent cross-site, and `Secure` whenever the site is served over https.
 */
export function oneTimeSecretCookieOpts(
  path: string,
  env: { WEB_BASE_URL?: string; NODE_ENV?: string } = process.env,
) {
  return {
    maxAge: ONE_TIME_SECRET_MAX_AGE_S,
    path,
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: shouldUseSecureCookies(null, env),
  };
}
