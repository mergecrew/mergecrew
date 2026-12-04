import { requestLogEntry } from './request-log';
import { UNMATCHED_ROUTE_LABEL } from '../modules/health/metrics';

describe('requestLogEntry', () => {
  it('logs the route template, org slug, status and latency, never the raw path', () => {
    const entry = requestLogEntry(
      {
        method: 'PATCH',
        path: '/v1/orgs/acme/projects/web',
        route: { path: '/v1/orgs/:slug/projects/:projectSlug' },
      },
      200,
      12.345,
    );
    expect(entry).toEqual({
      level: 'info',
      fields: {
        method: 'PATCH',
        route: '/v1/orgs/:slug/projects/:projectSlug',
        status: 200,
        org: 'acme',
        durationMs: 12.3,
      },
    });
  });

  it('4xx is a warning, 5xx an error', () => {
    expect(requestLogEntry({ method: 'POST', path: '/v1/orgs/acme/projects' }, 400, 1).level).toBe(
      'warn',
    );
    expect(requestLogEntry({ method: 'POST', path: '/v1/orgs/acme/projects' }, 503, 1).level).toBe(
      'error',
    );
  });

  it('unmatched routes share one label, and non-org paths carry no org', () => {
    const entry = requestLogEntry({ method: 'GET', path: '/v1/auth/whoami' }, 404, 0.4);
    expect(entry.fields).toMatchObject({ route: UNMATCHED_ROUTE_LABEL, org: null });
  });

  it('a malformed slug encoding does not throw', () => {
    expect(requestLogEntry({ method: 'GET', path: '/v1/orgs/%E0%A4%A/x' }, 404, 1).fields.org).toBe(
      '%E0%A4%A',
    );
  });
});
