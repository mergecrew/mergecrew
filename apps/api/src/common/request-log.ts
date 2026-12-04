import { ORG_SLUG_RE } from './auth-paths.js';
import { routeLabel } from '../modules/health/metrics.js';

/**
 * One structured line per API request: method, route template (never
 * the raw path, so ids and query strings stay out), status, org slug
 * and latency. 5xx log at error, 4xx at warn, the rest at info.
 */
export interface RequestLogEntry {
  level: 'info' | 'warn' | 'error';
  fields: {
    method: string;
    route: string;
    status: number;
    org: string | null;
    durationMs: number;
  };
}

export function requestLogEntry(
  req: { method: string; path: string; route?: { path?: unknown } },
  status: number,
  durationMs: number,
): RequestLogEntry {
  const m = req.path.match(ORG_SLUG_RE);
  let org: string | null = null;
  if (m) {
    try {
      org = decodeURIComponent(m[1]!);
    } catch {
      org = m[1]!;
    }
  }
  return {
    level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
    fields: {
      method: req.method,
      route: routeLabel(req),
      status,
      org,
      durationMs: Math.round(durationMs * 10) / 10,
    },
  };
}
