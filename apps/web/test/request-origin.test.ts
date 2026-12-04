import { describe, expect, it } from 'vitest';
import { crossSiteRequestProblem } from '../src/lib/request-origin';

const h = (o: Record<string, string>) => new Headers(o);
const env = { WEB_BASE_URL: 'https://app.example.com' };

describe('same-origin check for cookie-authenticated writes', () => {
  it('lets reads through', () => {
    expect(crossSiteRequestProblem('GET', h({ 'sec-fetch-site': 'cross-site' }), env)).toBeNull();
    expect(crossSiteRequestProblem('HEAD', h({}), env)).toBeNull();
  });

  it('accepts same-origin writes by Sec-Fetch-Site', () => {
    expect(crossSiteRequestProblem('POST', h({ 'sec-fetch-site': 'same-origin' }), env)).toBeNull();
  });

  it('refuses same-site and cross-site writes, even with a matching Origin', () => {
    for (const site of ['same-site', 'cross-site', 'none']) {
      expect(
        crossSiteRequestProblem(
          'POST',
          h({ 'sec-fetch-site': site, origin: 'https://app.example.com', host: 'app.example.com' }),
          env,
        ),
      ).toMatch(/cross-site/);
    }
  });

  it('falls back to Origin against the request host and WEB_BASE_URL', () => {
    expect(
      crossSiteRequestProblem(
        'DELETE',
        h({ origin: 'https://app.example.com', host: 'web:3000' }),
        env,
      ),
    ).toBeNull();
    expect(
      crossSiteRequestProblem(
        'POST',
        h({ origin: 'https://proxy.example.com', 'x-forwarded-host': 'proxy.example.com' }),
        {},
      ),
    ).toBeNull();
    expect(
      crossSiteRequestProblem(
        'POST',
        h({ origin: 'http://localhost:3000', host: 'localhost:3000' }),
        {},
      ),
    ).toBeNull();
    expect(
      crossSiteRequestProblem(
        'POST',
        h({ origin: 'https://evil.example.com', host: 'app.example.com' }),
        env,
      ),
    ).toMatch(/evil\.example\.com/);
    expect(
      crossSiteRequestProblem(
        'POST',
        h({ origin: 'https://sub.app.example.com', host: 'app.example.com' }),
        env,
      ),
    ).toMatch(/cross-site/);
  });

  it('refuses cookie writes with neither header', () => {
    expect(crossSiteRequestProblem('POST', h({ host: 'app.example.com' }), env)).toMatch(
      /missing Origin/,
    );
    expect(
      crossSiteRequestProblem('POST', h({ origin: 'null', host: 'app.example.com' }), env),
    ).toMatch(/missing Origin/);
  });

  it('leaves explicit bearer requests (API keys) alone', () => {
    expect(
      crossSiteRequestProblem('POST', h({ authorization: 'Bearer mc_live_x' }), env),
    ).toBeNull();
  });
});
