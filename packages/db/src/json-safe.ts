/**
 * Postgres can't store the NUL character (U+0000) in text or jsonb: a
 * write containing one fails with "unsupported Unicode escape sequence".
 * Tool output (command output, file contents) can contain it, so values
 * headed for a json column go through this first. NUL in strings and
 * object keys becomes U+FFFD; everything else is returned unchanged
 * (the same object when there was nothing to replace).
 */
export function withoutNul<T>(value: T): T {
  return strip(value, 0) as T;
}

const NUL = /\u0000/g;
const REPLACEMENT = '�';
/** Deeper than any real tool output; past it values are left as they are. */
const MAX_DEPTH = 64;

function strip(value: unknown, depth: number): unknown {
  if (typeof value === 'string')
    return value.includes('\u0000') ? value.replace(NUL, REPLACEMENT) : value;
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    value.forEach((v, i) => {
      const s = strip(v, depth + 1);
      if (s !== v) {
        out ??= value.slice();
        out[i] = s;
      }
    });
    return out ?? value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return value;
  let out: Record<string, unknown> | null = null;
  for (const [k, v] of Object.entries(value)) {
    const sk = strip(k, depth) as string;
    const sv = strip(v, depth + 1);
    if (sk !== k || sv !== v) {
      out ??= { ...(value as Record<string, unknown>) };
      if (sk !== k) delete out[k];
      out[sk] = sv;
    }
  }
  return out ?? value;
}
