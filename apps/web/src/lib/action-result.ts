/**
 * What a server action returns to the form that called it. Actions
 * return failures instead of throwing: in production Next replaces the
 * message of a thrown server-action error with a generic string, and an
 * uncaught one crashes the page. Kept free of server-only imports (and of
 * the `@/` alias) so client components and unit tests can use it.
 */

export type ActionFailure = { ok: false; error: string };

export type ActionResult<T = void> = ([T] extends [void] ? { ok: true } : { ok: true; data: T }) | ActionFailure;

/** Initial state for `useActionState` before the first submit. */
export type ActionState = ActionResult | null;

/** The fields of an API error the message is picked from. */
export interface ApiErrorLike {
  status: number;
  code: string | null;
  apiMessage: string | null;
}

function isApiErrorLike(e: unknown): e is ApiErrorLike {
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof (e as { status?: unknown }).status === 'number' &&
    'apiMessage' in e
  );
}

/** First letter upper-cased and a closing period, for API messages. */
function asSentence(message: string): string {
  const m = message.trim();
  if (!m) return m;
  const s = m[0]!.toUpperCase() + m.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/**
 * A message a person can act on for a failed API call: the API's own
 * message when it sent one, a role hint for a 403, otherwise `fallback`.
 * Never the raw `API 409: CONFLICT` string.
 */
export function actionErrorMessage(e: unknown, fallback: string): string {
  if (isApiErrorLike(e)) {
    if (e.status === 403 && (!e.apiMessage || e.apiMessage === 'forbidden')) {
      return "You don't have permission to do this in this organization. Ask an admin to change your role.";
    }
    if (e.status === 401) return 'Your session expired. Sign in again and retry.';
    if (e.apiMessage && e.status < 500) return asSentence(e.apiMessage);
  }
  return fallback;
}

/** `{ ok: false, error }` from a caught error. */
export function actionFailure(e: unknown, fallback: string): ActionFailure {
  return { ok: false, error: actionErrorMessage(e, fallback) };
}
