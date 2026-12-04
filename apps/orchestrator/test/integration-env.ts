/**
 * Gate for the integration suites in this folder. They need Postgres
 * (DATABASE_URL) and/or Redis (REDIS_URL); CI sets both (see
 * .github/workflows/ci.yml). When a service a suite needs isn't
 * configured, the suite is reported as skipped instead of failing (#903),
 * and its module-level clients are never built, so nothing tries to
 * connect.
 *
 *   const env = integrationEnv({ db: true, redis: true });
 *   const conn = env.when(() => new IORedis(REDIS_URL));
 *   env.describe('...', () => { ... });
 */
import { describe } from 'vitest';

export interface IntegrationEnv {
  /** Every service the suite needs is configured. */
  ready: boolean;
  /** `describe`, skipped when the suite's services aren't configured. */
  describe: typeof describe;
  /** Build a module-level client only when `ready`; never used otherwise. */
  when<T>(make: () => T): T;
}

export function integrationEnv(needs: { db?: boolean; redis?: boolean }): IntegrationEnv {
  const ready =
    (!needs.db || Boolean(process.env.DATABASE_URL)) &&
    (!needs.redis || Boolean(process.env.REDIS_URL));
  return {
    ready,
    describe: describe.skipIf(!ready) as typeof describe,
    when: <T>(make: () => T): T => (ready ? make() : (undefined as never)),
  };
}
