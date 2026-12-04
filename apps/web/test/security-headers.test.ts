import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config.mjs';

describe('security headers', () => {
  it('sends them on every path', async () => {
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === '/:path*');
    const byKey = Object.fromEntries(
      (all?.headers ?? []).map((x) => [x.key.toLowerCase(), x.value]),
    );
    expect(byKey['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(byKey['content-security-policy']).toContain("object-src 'none'");
    expect(byKey['content-security-policy-report-only']).toContain("default-src 'self'");
    expect(byKey['strict-transport-security']).toMatch(/max-age=\d+/);
    expect(byKey['x-frame-options']).toBe('DENY');
    expect(byKey['x-content-type-options']).toBe('nosniff');
    expect(byKey['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(nextConfig.poweredByHeader).toBe(false);
  });
});
