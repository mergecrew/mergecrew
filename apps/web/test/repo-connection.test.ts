import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GITHUB_INSTALL_ERROR_CODES,
  REAL_WORK_DOC_URL,
  REGISTER_APP_DOC_URL,
  UNKNOWN_REPO_CONNECTION,
  githubInstallErrorMessage,
  realWorkNotice,
  repoFormView,
  type RepoConnectionStatus,
} from '../src/lib/repo-connection';

const ALL_MISSING = [
  'GITHUB_APP_SLUG',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY_FILE',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
];
/** The localhost trial stack: no App, dev auto-login, demo mode on. */
const TRIAL: RepoConnectionStatus = {
  app: { configured: false, missing: ALL_MISSING },
  manualRepos: false,
};
/** A local development setup without an App yet. */
const DEV_NO_APP: RepoConnectionStatus = { ...TRIAL, manualRepos: true };
/** A self-hosted or hosted instance with its own App. */
const READY: RepoConnectionStatus = { app: { configured: true, missing: [] }, manualRepos: false };

describe('realWorkNotice (#873)', () => {
  it('names the next step on the trial stack (demo mode, no App)', () => {
    const n = realWorkNotice({ demoMode: true, status: TRIAL })!;
    expect(n.body[0]).toMatch(/^Next step for real work: register a GitHub App/);
    expect(n.body[0]).toContain('MERGECREW_DEMO_MODE=0');
    expect(n.body.join(' ')).toMatch(/no run opens a pull request/);
    expect(n.links.map((l) => l.href)).toEqual([REAL_WORK_DOC_URL, REGISTER_APP_DOC_URL]);
  });

  it('only asks to turn demo mode off when the App is there', () => {
    const n = realWorkNotice({ demoMode: true, status: READY })!;
    expect(n.title).toBe('Demo mode is on');
    expect(n.body[0]).toMatch(/MERGECREW_DEMO_MODE=0/);
    expect(n.body.join(' ')).not.toMatch(/GitHub App/);
  });

  it('lists the App variables still to set when only the App is missing', () => {
    const n = realWorkNotice({
      demoMode: false,
      status: { app: { configured: false, missing: ['GITHUB_APP_ID'] }, manualRepos: false },
    })!;
    expect(n.title).toBe('No GitHub App is configured on this server');
    expect(n.body[0]).toMatch(/Still to set: GITHUB_APP_ID\.$/);
    expect(n.links).toEqual([{ label: 'Register the GitHub App', href: REGISTER_APP_DOC_URL }]);
  });

  it('says nothing on a stack that can do real work', () => {
    expect(realWorkNotice({ demoMode: false, status: READY })).toBeNull();
    // An API that didn't answer doesn't raise a false alarm.
    expect(realWorkNotice({ demoMode: false, status: UNKNOWN_REPO_CONNECTION })).toBeNull();
  });
});

describe('repoFormView (#873)', () => {
  const base = { connected: false, installed: false, hasDropdown: false };

  it("never offers an install without the instance's own App", () => {
    for (const status of [TRIAL, DEV_NO_APP]) {
      for (const surface of ['wizard', 'settings'] as const) {
        const v = repoFormView({ ...base, status, surface });
        expect(v.install).toBe(false);
        expect(v.appMissing).toEqual(ALL_MISSING);
      }
    }
  });

  it('offers nothing that would be refused on the trial stack', () => {
    const v = repoFormView({ ...base, status: TRIAL, surface: 'wizard' });
    expect(v).toMatchObject({ typedRepo: false, manualShortcut: false, fields: false });
  });

  it('keeps the typed-repo shortcut where the API takes it (local development)', () => {
    const wizard = repoFormView({ ...base, status: DEV_NO_APP, surface: 'wizard' });
    expect(wizard).toMatchObject({ typedRepo: true, manualShortcut: true, fields: true });
    // Back from an install, the wizard sends that installation, never the shortcut.
    const installed = repoFormView({
      ...base,
      installed: true,
      status: DEV_NO_APP,
      surface: 'wizard',
    });
    expect(installed.typedRepo).toBe(false);
  });

  it('with an App: install first, and only settings takes a typed installation id', () => {
    const wizard = repoFormView({ ...base, status: READY, surface: 'wizard' });
    expect(wizard).toMatchObject({
      install: true,
      appMissing: null,
      typedRepo: false,
      fields: false,
    });
    const settings = repoFormView({ ...base, status: READY, surface: 'settings' });
    expect(settings).toMatchObject({
      install: true,
      typedRepo: true,
      manualShortcut: false,
      fields: true,
    });
  });

  it('shows the picker after an install, and says when repos could not be listed', () => {
    const picked = repoFormView({
      ...base,
      installed: true,
      hasDropdown: true,
      status: READY,
      surface: 'wizard',
    });
    expect(picked).toMatchObject({ install: false, listFailed: false, fields: true });
    const empty = repoFormView({ ...base, installed: true, status: READY, surface: 'wizard' });
    expect(empty).toMatchObject({ listFailed: true, fields: false });
  });

  it('keeps a connected repo editable', () => {
    const v = repoFormView({ ...base, connected: true, status: TRIAL, surface: 'settings' });
    expect(v.fields).toBe(true);
  });
});

describe('githubInstallErrorMessage (#873)', () => {
  it('explains the codes the install flow sends back', () => {
    expect(githubInstallErrorMessage('bad_state')).toEqual({
      code: 'bad_state',
      message: 'The install link expired. Click Install GitHub App again.',
    });
    expect(githubInstallErrorMessage('oauth_not_configured')!.message).toMatch(
      /Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET on the API and restart it/,
    );
    expect(githubInstallErrorMessage('installation_admin_required')!.message).toMatch(
      /Members read permission/,
    );
    expect(githubInstallErrorMessage('app_not_configured')!.message).toMatch(
      /No GitHub App is configured/,
    );
    expect(githubInstallErrorMessage(['bad_callback', 'x'])!.code).toBe('bad_callback');
  });

  it('turns status-derived codes into a sentence', () => {
    expect(githubInstallErrorMessage('upstream_502')!.message).toMatch(/the API answered 502/);
    expect(githubInstallErrorMessage('confirm_403')!.message).toMatch(/operator role/);
    expect(githubInstallErrorMessage('confirm_500')!.message).toMatch(/answered 500/);
  });

  it('never echoes anything that is not one of its codes', () => {
    expect(githubInstallErrorMessage('<script>')).toEqual({
      code: 'unknown',
      message: 'The GitHub App install didn’t finish.',
    });
    expect(githubInstallErrorMessage(undefined)).toBeNull();
    expect(githubInstallErrorMessage('')).toBeNull();
  });

  it('every code is in the troubleshooting table of docs/connect-repo.md', () => {
    const doc = readFileSync(join(__dirname, '../../../docs/connect-repo.md'), 'utf8');
    for (const code of GITHUB_INSTALL_ERROR_CODES) {
      expect(doc, code).toContain(`?github_install_error=${code}\``);
    }
  });
});
