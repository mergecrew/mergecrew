/**
 * Request-target parsing and host matching for the egress proxy.
 *
 * Host matching is the shared rule from @mergecrew/sandbox-driver/egress
 * (exact names, `*.suffix` wildcards, `*`), the same one the agents' HTTP
 * tools apply to the project's allowlist.
 */
import { hostMatchesAllowlist, normalizeEgressHost } from '@mergecrew/sandbox-driver/egress';

export { hostMatchesAllowlist, normalizeEgressHost };

export interface Target {
  /** Normalised: lower-case, no brackets, no trailing dot. */
  host: string;
  port: number;
}

function port(raw: string): number | null {
  if (!/^[0-9]{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65_535 ? n : null;
}

/** DNS name or IP literal characters only: no userinfo, path or whitespace. */
const HOST_CHARS = /^[A-Za-z0-9.\-_:]+$/;

/**
 * Parse a CONNECT request-target (`host:port`, `[v6]:port`). Returns null
 * when malformed.
 */
export function parseAuthority(authority: string): Target | null {
  let host: string;
  let rawPort: string;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0 || authority[end + 1] !== ':') return null;
    host = authority.slice(1, end);
    rawPort = authority.slice(end + 2);
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon <= 0) return null;
    host = authority.slice(0, colon);
    rawPort = authority.slice(colon + 1);
    if (host.includes(':')) return null; // bare IPv6 must be bracketed
  }
  const p = port(rawPort);
  if (p === null || !host || host.length > 253 || !HOST_CHARS.test(host)) return null;
  const normalized = normalizeEgressHost(host);
  return normalized ? { host: normalized, port: p } : null;
}

/**
 * Parse an absolute-form request-target for plain HTTP
 * (`http://host[:port]/path?query`). Returns the target and the
 * origin-form path to send upstream, or null when it isn't one.
 */
export function parseAbsoluteHttp(target: string): (Target & { path: string }) | null {
  if (!/^http:\/\//i.test(target)) return null;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || u.username || u.password || !u.hostname) return null;
  const host = normalizeEgressHost(u.hostname);
  if (!host || !HOST_CHARS.test(host)) return null;
  const p = u.port ? port(u.port) : 80;
  if (p === null) return null;
  return { host, port: p, path: `${u.pathname || '/'}${u.search}` };
}

/** `"443,80"` → [443, 80]. Throws on anything that isn't a port. */
export function parsePortList(raw: string): number[] {
  const out: number[] = [];
  for (const part of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const p = port(part);
    if (p === null) throw new Error(`not a port: "${part}"`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** Comma-separated host list, normalised. */
export function parseHostList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => normalizeEgressHost(s))
    .filter((s) => s.length > 0);
}
