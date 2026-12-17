import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { MergecrewError } from '@mergecrew/domain';
import { GitHubAppController } from './github-app.controller';
import {
  signInstallState,
  verifyInstallGrant,
  verifyInstallState,
  type InstallStateClaims,
} from './github-install-tokens';
import type { FetchLike } from './github-install-verifier';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';
const USER_ID = '00000000-0000-0000-0000-0000000000u1';
const WEB = 'https://web.example';

const baseClaims: InstallStateClaims = {
  userId: USER_ID,
  orgId: ORG_ID,
  orgSlug: 'acme',
  projectSlug: 'shop',
  from: 'settings',
};

function makeController(opts: {
  user?: { userId: string } | undefined;
  org?: { id: string; slug: string } | null;
  role?: string | null;
  fetchImpl?: FetchLike;
} = {}) {
  const tenant = { user: () => ('user' in opts ? opts.user : { userId: USER_ID }) } as any;
  const prisma = {
    withSystem: async (fn: (db: any) => Promise<unknown>) =>
      fn({
        organization: { findFirst: async () => ('org' in opts ? opts.org : { id: ORG_ID, slug: 'acme' }) },
        membership: {
          findFirst: async () => {
            const role = 'role' in opts ? opts.role : 'operator';
            return role ? { role } : null;
          },
        },
      }),
  } as any;
  const c = new GitHubAppController(tenant, prisma);
  if (opts.fetchImpl) c.fetchImpl = opts.fetchImpl;
  return c;
}

/**
 * Fake GitHub: token exchange + /user/installations + the admin checks
 * (/user for user-account installs, /user/memberships/orgs/:org for
 * org installs).
 */
function fakeGitHub(
  installations: Array<{ id: number; login: string; type?: 'User' | 'Organization' }>,
  opts: { tokenOk?: boolean; me?: string; orgRoles?: Record<string, { role: string; state: string } | number> } = {},
) {
  const calls: string[] = [];
  const impl: FetchLike = async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.startsWith('https://github.com/login/oauth/access_token')) {
      const body = JSON.parse(init?.body ?? '{}');
      if (opts.tokenOk === false || body.code !== 'good-code') {
        return { ok: true, status: 200, json: async () => ({ error: 'bad_verification_code' }) };
      }
      return { ok: true, status: 200, json: async () => ({ access_token: 'ghu_user_token' }) };
    }
    if (url.startsWith('https://api.github.com/user/installations')) {
      expect(init?.headers?.authorization).toBe('Bearer ghu_user_token');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total_count: installations.length,
          installations: installations.map((i) => ({
            id: i.id,
            target_type: i.type ?? 'Organization',
            account: { login: i.login, type: i.type ?? 'Organization' },
          })),
        }),
      };
    }
    if (url === 'https://api.github.com/user') {
      expect(init?.headers?.authorization).toBe('Bearer ghu_user_token');
      return { ok: true, status: 200, json: async () => ({ login: opts.me ?? 'octocat' }) };
    }
    const m = url.match(/^https:\/\/api\.github\.com\/user\/memberships\/orgs\/([^/?]+)$/);
    if (m) {
      expect(init?.headers?.authorization).toBe('Bearer ghu_user_token');
      const v = (opts.orgRoles ?? { 'acme-gh': { role: 'admin', state: 'active' } })[decodeURIComponent(m[1]!)];
      if (v === undefined) return { ok: false, status: 404, json: async () => ({}) };
      if (typeof v === 'number') return { ok: false, status: v, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => v };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { impl, calls };
}

describe('GitHubAppController', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.WEB_BASE_URL = WEB;
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.GITHUB_APP_CLIENT_ID = 'Iv1.client';
    process.env.GITHUB_APP_CLIENT_SECRET = 'client-secret';
    process.env.GITHUB_APP_SLUG = 'mergecrew-test';
    process.env.GITHUB_APP_ID = '123456';
    process.env.GITHUB_APP_PRIVATE_KEY = 'test-key';
    delete process.env.GITHUB_APP_PRIVATE_KEY_FILE;
    delete process.env.GITHUB_APP_INSTALL_REDIRECT_URI;
    delete process.env.MERGECREW_PUBLIC_API_BASE_URL;
  });
  afterAll(() => {
    process.env = saved;
  });

  describe('install', () => {
    it('signs state carrying user + org for an operator member', async () => {
      const r = await makeController().install('acme', 'shop', 'wizard');
      const u = new URL(r.url);
      expect(u.origin + u.pathname).toBe('https://github.com/apps/mergecrew-test/installations/new');
      const claims = verifyInstallState(u.searchParams.get('state')!);
      expect(claims).toMatchObject({ userId: USER_ID, orgId: ORG_ID, orgSlug: 'acme', projectSlug: 'shop', from: 'wizard' });
      expect(claims?.installationId).toBeUndefined();
    });

    it('refuses non-members, viewers and unknown orgs', async () => {
      await expect(makeController({ role: null }).install('acme')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(makeController({ role: 'viewer' }).install('acme')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(makeController({ org: null }).install('nope')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("never sends a self-host without its own App to someone else's App (#873)", async () => {
      delete process.env.GITHUB_APP_SLUG;
      delete process.env.GITHUB_APP_ID;
      const err = await makeController()
        .install('acme', 'shop', 'wizard')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MergecrewError);
      expect(err).toMatchObject({
        code: 'GITHUB_APP_NOT_CONFIGURED',
        httpStatus: 409,
        details: { missing: ['GITHUB_APP_SLUG', 'GITHUB_APP_ID'] },
      });
      expect((err as Error).message).toMatch(/Set GITHUB_APP_SLUG, GITHUB_APP_ID on the API/);
    });

    it('refuses an App without the key that lists its repos', async () => {
      delete process.env.GITHUB_APP_PRIVATE_KEY;
      await expect(makeController().install('acme', 'shop')).rejects.toMatchObject({
        code: 'GITHUB_APP_NOT_CONFIGURED',
        details: { missing: ['GITHUB_APP_PRIVATE_KEY_FILE'] },
      });
    });
  });

  describe('status', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    it('reports the App setup and whether repos may be typed in', () => {
      process.env.NODE_ENV = 'development';
      process.env.MERGECREW_DEV_AUTO_LOGIN = 'true';
      delete process.env.MERGECREW_DEMO_MODE;
      expect(makeController().status()).toEqual({
        app: { configured: true, missing: [] },
        manualRepos: true,
      });
      // The trial stack: no App, demo mode on.
      for (const k of [
        'GITHUB_APP_SLUG',
        'GITHUB_APP_ID',
        'GITHUB_APP_PRIVATE_KEY',
        'GITHUB_APP_CLIENT_ID',
        'GITHUB_APP_CLIENT_SECRET',
      ]) {
        delete process.env[k];
      }
      process.env.MERGECREW_DEMO_MODE = '1';
      expect(makeController().status()).toEqual({
        app: {
          configured: false,
          missing: [
            'GITHUB_APP_SLUG',
            'GITHUB_APP_ID',
            'GITHUB_APP_PRIVATE_KEY_FILE',
            'GITHUB_APP_CLIENT_ID',
            'GITHUB_APP_CLIENT_SECRET',
          ],
        },
        manualRepos: false,
      });
    });

    it('needs a signed-in user', () => {
      expect(() => makeController({ user: undefined }).status()).toThrow(UnauthorizedException);
    });
  });

  describe('callback', () => {
    it('rejects missing or tampered state', async () => {
      const c = makeController();
      expect((await c.callback('1', undefined)).url).toBe(`${WEB}/?github_install_error=bad_callback`);
      const good = signInstallState(baseClaims);
      const [payload, sig] = good.split('.');
      const forged = Buffer.from(
        JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), orgId: 'other' }),
      ).toString('base64url');
      expect((await c.callback('1', `${forged}.${sig}`)).url).toBe(`${WEB}/?github_install_error=bad_state`);
    });

    it('sends an expired install link back to where the install started', async () => {
      const old = signInstallState(baseClaims, Date.now() - 16 * 60 * 1000);
      expect((await makeController().callback('1', old)).url).toBe(
        `${WEB}/orgs/acme/projects/shop/settings?github_install_error=bad_state`,
      );
      const fromWizard = signInstallState(
        { ...baseClaims, from: 'wizard' },
        Date.now() - 16 * 60 * 1000,
      );
      expect((await makeController().callback('1', fromWizard)).url).toBe(
        `${WEB}/orgs/acme/onboarding?github_install_error=bad_state`,
      );
    });

    it('without a code, pins the installation and sends the user through GitHub OAuth', async () => {
      const r = await makeController().callback('4242', signInstallState(baseClaims), 'install');
      const u = new URL(r.url);
      expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
      expect(u.searchParams.get('client_id')).toBe('Iv1.client');
      const pinned = verifyInstallState(u.searchParams.get('state')!);
      expect(pinned).toMatchObject({ ...baseClaims, installationId: '4242', setupAction: 'install' });
    });

    it('passes redirect_uri when the public API URL is configured', async () => {
      process.env.MERGECREW_PUBLIC_API_BASE_URL = 'https://api.example/';
      const r = await makeController().callback('4242', signInstallState(baseClaims));
      expect(new URL(r.url).searchParams.get('redirect_uri')).toBe(
        'https://api.example/v1/integrations/github/install/callback',
      );
    });

    it('refuses a query installation_id that differs from the pinned one', async () => {
      const pinned = signInstallState({ ...baseClaims, installationId: '4242' });
      const r = await makeController().callback('9999', pinned, undefined, 'good-code');
      expect(r.url).toBe(`${WEB}/orgs/acme/projects/shop/settings?github_install_error=bad_callback`);
    });

    it('issues a grant when GitHub lists the installation for the user', async () => {
      const gh = fakeGitHub([{ id: 1, login: 'someone' }, { id: 4242, login: 'acme-gh' }]);
      const pinned = signInstallState({ ...baseClaims, installationId: '4242', setupAction: 'install' });
      const r = await makeController({ fetchImpl: gh.impl }).callback(undefined, pinned, undefined, 'good-code');
      const u = new URL(r.url);
      expect(u.origin + u.pathname).toBe(`${WEB}/orgs/acme/github-install/complete`);
      const grant = verifyInstallGrant(u.searchParams.get('grant')!);
      expect(grant).toMatchObject({
        userId: USER_ID,
        orgId: ORG_ID,
        installationId: '4242',
        accountLogin: 'acme-gh',
        accountType: 'Organization',
        adminVerified: true,
        setupAction: 'install',
      });
      expect(gh.calls[0]).toMatch(/^POST https:\/\/github.com\/login\/oauth\/access_token/);
    });

    it('also accepts the code GitHub sends when OAuth-during-install is enabled', async () => {
      const gh = fakeGitHub([{ id: 4242, login: 'acme-gh' }]);
      const r = await makeController({ fetchImpl: gh.impl }).callback(
        '4242',
        signInstallState(baseClaims),
        'install',
        'good-code',
      );
      expect(new URL(r.url).pathname).toBe('/orgs/acme/github-install/complete');
    });

    it('refuses an org installation when the user is only a member, not an admin', async () => {
      for (const roles of [
        { 'acme-gh': { role: 'member', state: 'active' } },
        { 'acme-gh': { role: 'admin', state: 'pending' } },
        {},
        { 'acme-gh': 403 }, // App lacks "Members: read" → fail closed
      ]) {
        const gh = fakeGitHub([{ id: 4242, login: 'acme-gh' }], { orgRoles: roles as any });
        const r = await makeController({ fetchImpl: gh.impl }).callback(
          '4242',
          signInstallState(baseClaims),
          undefined,
          'good-code',
        );
        expect(r.url).toBe(`${WEB}/orgs/acme/projects/shop/settings?github_install_error=installation_admin_required`);
      }
    });

    it('binds a user-account installation only for that same GitHub user', async () => {
      const mine = fakeGitHub([{ id: 4242, login: 'ThiagoTigaz', type: 'User' }], { me: 'thiagotigaz' });
      const ok = await makeController({ fetchImpl: mine.impl }).callback('4242', signInstallState(baseClaims), undefined, 'good-code');
      expect(new URL(ok.url).pathname).toBe('/orgs/acme/github-install/complete');
      expect(verifyInstallGrant(new URL(ok.url).searchParams.get('grant')!)).toMatchObject({ accountType: 'User' });

      const collaborator = fakeGitHub([{ id: 4242, login: 'thiagotigaz', type: 'User' }], { me: 'someone-else' });
      const no = await makeController({ fetchImpl: collaborator.impl }).callback('4242', signInstallState(baseClaims), undefined, 'good-code');
      expect(no.url).toContain('github_install_error=installation_admin_required');
    });

    it("refuses an installation the GitHub user can't access", async () => {
      const gh = fakeGitHub([{ id: 1, login: 'mine' }]);
      const r = await makeController({ fetchImpl: gh.impl }).callback(
        '4242',
        signInstallState(baseClaims),
        undefined,
        'good-code',
      );
      expect(r.url).toBe(`${WEB}/orgs/acme/projects/shop/settings?github_install_error=installation_not_accessible`);
    });

    it('fails closed when the code exchange fails', async () => {
      const gh = fakeGitHub([{ id: 4242, login: 'acme-gh' }], { tokenOk: false });
      const r = await makeController({ fetchImpl: gh.impl }).callback(
        '4242',
        signInstallState({ ...baseClaims, from: 'wizard' }),
        undefined,
        'good-code',
      );
      expect(r.url).toBe(`${WEB}/orgs/acme/onboarding?github_install_error=github_verify_failed`);
    });

    it('fails closed when the App OAuth client is not configured', async () => {
      delete process.env.GITHUB_APP_CLIENT_SECRET;
      const r = await makeController().callback('4242', signInstallState(baseClaims), undefined, 'good-code');
      expect(r.url).toContain('github_install_error=oauth_not_configured');
    });
  });
});
