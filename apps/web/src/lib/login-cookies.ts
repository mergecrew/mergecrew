import {
  JWT_OVERRIDE_COOKIE,
  MAGIC_LINK_STATE_COOKIE,
  MFA_PENDING_COOKIE,
  MFA_PENDING_MAX_AGE_S,
  SESSION_MAX_AGE_S,
  SIGNED_OUT_COOKIE,
  USER_OVERRIDE_COOKIE,
  cookieOpts,
  expiredCookieOpts,
  type CookieOpts,
} from './auth-cookies';
import { LOGIN_NEXT_COOKIE, safeNextPath } from './safe-next';

export interface CookieWrite {
  name: string;
  value: string;
  opts: CookieOpts;
}

export type LoginUser = { id: string; email: string; name: string | null };

export type FirstFactorResult =
  | { token: string; user: LoginUser }
  | { mfaRequired: true; mfaToken: string; user: LoginUser };

/**
 * Cookie writes that turn an API login response into browser state.
 * A full session sets `mergecrew_jwt` + `mergecrew_user`; an MFA-enrolled
 * user only gets the short-lived pre-MFA cookie and must pass /login/mfa.
 * Either way the magic-link marker and the dev sign-out flag are cleared;
 * the saved `next` only once the session is full, so it outlives the MFA
 * challenge. Pure so route handlers and server actions apply the same
 * writes.
 */
export function loginCookieWrites(result: FirstFactorResult, secure: boolean): CookieWrite[] {
  const clear = (name: string): CookieWrite => ({ name, value: '', opts: expiredCookieOpts(secure) });
  const writes: CookieWrite[] = [clear(MAGIC_LINK_STATE_COOKIE), clear(SIGNED_OUT_COOKIE)];
  if ('mfaRequired' in result && result.mfaRequired) {
    writes.push(
      clear(JWT_OVERRIDE_COOKIE),
      clear(USER_OVERRIDE_COOKIE),
      {
        name: MFA_PENDING_COOKIE,
        value: JSON.stringify({ t: result.mfaToken, u: result.user }),
        opts: cookieOpts(MFA_PENDING_MAX_AGE_S, secure),
      },
    );
    return writes;
  }
  const full = result as { token: string; user: LoginUser };
  writes.push(
    clear(MFA_PENDING_COOKIE),
    clear(LOGIN_NEXT_COOKIE),
    { name: JWT_OVERRIDE_COOKIE, value: full.token, opts: cookieOpts(SESSION_MAX_AGE_S, secure) },
    { name: USER_OVERRIDE_COOKIE, value: JSON.stringify(full.user), opts: cookieOpts(SESSION_MAX_AGE_S, secure) },
  );
  return writes;
}

/** Writes that remove every BFF session cookie (sign-out). */
export function signOutCookieWrites(secure: boolean): CookieWrite[] {
  return [
    JWT_OVERRIDE_COOKIE,
    USER_OVERRIDE_COOKIE,
    MFA_PENDING_COOKIE,
    MAGIC_LINK_STATE_COOKIE,
    LOGIN_NEXT_COOKIE,
  ].map((name) => ({ name, value: '', opts: expiredCookieOpts(secure) }));
}

/**
 * The write that remembers (or forgets) where to return after sign-in.
 * Lives as long as an emailed sign-in link; only a safe `next` is kept.
 */
export function loginNextCookieWrite(next: unknown, secure: boolean, maxAgeS: number): CookieWrite {
  const path = safeNextPath(next);
  return path
    ? { name: LOGIN_NEXT_COOKIE, value: path, opts: cookieOpts(maxAgeS, secure) }
    : { name: LOGIN_NEXT_COOKIE, value: '', opts: expiredCookieOpts(secure) };
}

/**
 * Where to send the browser after a first-factor login: the MFA
 * challenge, else the saved `next` when it's a safe same-origin path,
 * else `/`.
 */
export function postLoginPath(result: FirstFactorResult, next?: unknown): string {
  if ('mfaRequired' in result && result.mfaRequired) return '/login/mfa';
  return safeNextPath(next) ?? '/';
}
