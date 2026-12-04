/**
 * Security headers on every response.
 *
 * The enforced CSP only carries directives that can't break the app:
 * no framing, no <base> or plugin tricks. The full policy runs as
 * Content-Security-Policy-Report-Only first: the App Router renders
 * inline bootstrap scripts, so script-src still needs 'unsafe-inline'
 * until pages get per-request nonces. Violations show in the browser
 * console; tighten and enforce once it is quiet.
 */
const ENFORCED_CSP = ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'"].join('; ');

const REPORT_ONLY_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  // Avatars come from the OAuth providers; screenshots are data:/blob: URLs.
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

const SECURITY_HEADERS = [
  { key: 'Content-Security-Policy', value: ENFORCED_CSP },
  { key: 'Content-Security-Policy-Report-Only', value: REPORT_ONLY_CSP },
  // Browsers ignore HSTS on plain-http responses, so localhost trials are unaffected.
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: SECURITY_HEADERS }];
  },
  // `standalone` output bundles a minimal `server.js` + node_modules slice
  // so Dockerfile.web can ship the app with the smallest possible runtime
  // surface — node:bookworm-slim + the standalone output, nothing else.
  output: 'standalone',
  experimental: {
    // Same-origin server actions are always allowed; this list only adds
    // extra origins. localhost is a dev convenience and is not accepted by
    // production builds.
    serverActions: {
      allowedOrigins:
        process.env.NODE_ENV === 'production' ? ['mergecrew.dev'] : ['localhost:3000', 'mergecrew.dev'],
    },
  },
  // `/api/v1/*` is proxied to the API tier by a runtime route handler at
  // apps/web/src/app/api/v1/[...path]/route.ts. We used to declare it
  // here via `rewrites()`, but Next.js evaluates the rewrites map at
  // build time — the standalone Docker image baked the localhost default
  // and ignored `API_BASE_URL=http://api:4000` at runtime, surfacing as
  // `ECONNREFUSED 127.0.0.1:4000` from the web container.
};

export default nextConfig;
