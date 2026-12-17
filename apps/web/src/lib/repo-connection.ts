/**
 * What connecting a repo can do on this instance, and the copy that says
 * so (#873). The API reports whether a GitHub App is configured and
 * whether a repo may be typed in by hand (`GET
 * /v1/integrations/github/status`); the setup wizard and the project's
 * Repository settings only offer what works. Pure, so it's unit-tested.
 */

const DOCS = 'https://github.com/mergecrew/mergecrew/blob/main/docs';
export const CONNECT_REPO_DOC_URL = `${DOCS}/connect-repo.md`;
export const REGISTER_APP_DOC_URL = `${DOCS}/connect-repo.md#register-the-github-app`;
export const INSTALL_TROUBLESHOOTING_DOC_URL = `${DOCS}/connect-repo.md#if-the-install-doesnt-finish`;
export const REAL_WORK_DOC_URL = `${DOCS}/getting-started.md#pick-a-stack-for-real-work`;

export interface RepoConnectionStatus {
  app: { configured: boolean; missing: string[] };
  /** A typed `owner/repo` can be connected without the App (local development only). */
  manualRepos: boolean;
}

/**
 * Used when the API doesn't answer: offer the install as before and no
 * shortcut, so nothing is promised that the API would refuse.
 */
export const UNKNOWN_REPO_CONNECTION: RepoConnectionStatus = {
  app: { configured: true, missing: [] },
  manualRepos: false,
};

export interface DocLink {
  label: string;
  href: string;
}

export interface Notice {
  title: string;
  /** Sentences, in order. The first one says what to do next. */
  body: string[];
  links: DocLink[];
}

/**
 * The wizard's banner when this stack can't do real work: demo mode is
 * on (every agent step returns canned output) or no GitHub App is
 * configured (no repo can be reached). Null when neither is true.
 */
export function realWorkNotice(opts: {
  demoMode: boolean;
  status: RepoConnectionStatus;
}): Notice | null {
  const noApp = !opts.status.app.configured;
  if (!opts.demoMode && !noApp) return null;
  const setVars = opts.status.app.missing.length
    ? ` Still to set: ${opts.status.app.missing.join(', ')}.`
    : '';
  if (opts.demoMode && noApp) {
    return {
      title: 'This stack runs a demo, not real work',
      body: [
        'Next step for real work: register a GitHub App, then run Mergecrew from a development setup or a self-hosted install with its GITHUB_APP_* variables set and MERGECREW_DEMO_MODE=0.',
        'Here, demo mode is on, so every agent step returns canned output and no run opens a pull request. No GitHub App is configured either, so repos can’t be connected. You can still click through the steps below to see them.',
      ],
      links: [
        { label: 'Pick a stack for real work', href: REAL_WORK_DOC_URL },
        { label: 'Register the GitHub App', href: REGISTER_APP_DOC_URL },
      ],
    };
  }
  if (opts.demoMode) {
    return {
      title: 'Demo mode is on',
      body: [
        'Next step for real work: restart the stack with MERGECREW_DEMO_MODE=0 and add an LLM provider.',
        'Until then every agent step returns canned output, so runs never open a pull request.',
      ],
      links: [{ label: 'Pick a stack for real work', href: REAL_WORK_DOC_URL }],
    };
  }
  return {
    title: 'No GitHub App is configured on this server',
    body: [
      `Next step for real work: register a GitHub App and set its variables on the API, then restart it.${setVars}`,
      'Until then, repos can’t be connected and runs can’t open pull requests.',
    ],
    links: [{ label: 'Register the GitHub App', href: REGISTER_APP_DOC_URL }],
  };
}

export interface RepoFormView {
  /** Offer "Install GitHub App". */
  install: boolean;
  /** No App on this instance: the variables still to set, else null. */
  appMissing: string[] | null;
  /** The App was installed, but its repos couldn't be listed. */
  listFailed: boolean;
  /** Typing `owner/repo` can connect (the dev shortcut, or settings with an installation id). */
  typedRepo: boolean;
  /** The local-development shortcut (no App) is available. */
  manualShortcut: boolean;
  /** Show the repo fields and the Connect button. */
  fields: boolean;
}

/** Which parts of the repo form work here. */
export function repoFormView(opts: {
  status: RepoConnectionStatus;
  surface: 'wizard' | 'settings';
  /** A repo is already connected. */
  connected: boolean;
  /** Just back from a GitHub App install. */
  installed: boolean;
  /** The installation's repos are listed for picking. */
  hasDropdown: boolean;
}): RepoFormView {
  const { app, manualRepos } = opts.status;
  // In the wizard a typed repo is sent without an installation id: only
  // the dev shortcut takes it. Settings also has an installation id field.
  const typedRepo =
    opts.surface === 'wizard' ? manualRepos && !opts.installed : manualRepos || app.configured;
  return {
    install: app.configured && !opts.connected && !opts.installed,
    appMissing: app.configured ? null : app.missing,
    listFailed: opts.installed && !opts.hasDropdown,
    typedRepo,
    manualShortcut: manualRepos,
    fields: opts.hasDropdown || opts.connected || typedRepo,
  };
}

const INSTALL_ERRORS: Record<string, string> = {
  app_not_configured:
    'No GitHub App is configured on this server, so there is nothing to install. Register one and set its GITHUB_APP_* variables on the API, then restart it.',
  oauth_not_configured:
    'The API can’t check the installation with GitHub. Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET on the API and restart it.',
  bad_state: 'The install link expired. Click Install GitHub App again.',
  bad_callback:
    'GitHub sent you back without a valid install link, for example after installing the App from GitHub directly. Start from Install GitHub App here.',
  installation_not_accessible:
    'The GitHub account you authorized can’t see that installation. Authorize with a GitHub account that can.',
  installation_admin_required:
    'Only an admin of that GitHub organization can connect it. Install as an org admin, and give the App the Members read permission.',
  installation_bound_to_other_org:
    'That installation is connected to another Mergecrew organization. Connect from that org, or uninstall it there first.',
  github_verify_failed:
    'GitHub didn’t answer while checking the installation. Try the install again.',
};

/** Every install error code with its own message (docs/connect-repo.md lists each). */
export const GITHUB_INSTALL_ERROR_CODES = Object.keys(INSTALL_ERRORS);

/**
 * The message for a `?github_install_error=` code, or null when there is
 * none. Codes come from the URL, so anything unexpected gets a generic
 * message and is never echoed unless it looks like one of ours.
 */
export function githubInstallErrorMessage(raw: unknown): { code: string; message: string } | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !value) return null;
  const code = /^[a-z0-9_]{1,64}$/.test(value) ? value : 'unknown';
  const known = INSTALL_ERRORS[code];
  if (known) return { code, message: known };
  const upstream = /^upstream_(\d{3})$/.exec(code);
  if (upstream) {
    return {
      code,
      message: `The install couldn’t start: the API answered ${upstream[1]}. Try again, and check the API logs if it keeps failing.`,
    };
  }
  const confirm = /^confirm_(\d{3})$/.exec(code);
  if (confirm) {
    return {
      code,
      message:
        confirm[1] === '403'
          ? 'The installation couldn’t be connected to this organization: it needs the operator role or higher.'
          : `The installation couldn’t be connected to this organization (the API answered ${confirm[1]}). Click Install GitHub App again.`,
    };
  }
  return { code, message: 'The GitHub App install didn’t finish.' };
}
