/**
 * Trusted-only intake for pull requests (GitHubProvider.assertPullRequestEligible).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state: {
  pr: any;
  events: any[];
  roles: Record<string, string>;
  failPermission?: boolean;
  failPr?: boolean;
} = { pr: null, events: [], roles: {} };

const kitMock = {
  pulls: {
    get: vi.fn(async () => {
      if (state.failPr) throw Object.assign(new Error('Not Found'), { status: 404 });
      return { data: state.pr };
    }),
  },
  request: vi.fn(async (_route: string, p: any) => {
    if (state.failPermission) throw Object.assign(new Error('Server Error'), { status: 502 });
    return { data: { role_name: state.roles[p.username] ?? 'none' } };
  }),
  paginate: vi.fn(async () => state.events),
};

vi.mock('@octokit/auth-app', () => ({ createAppAuth: () => async () => ({ token: 'gh_test_token' }) }));
vi.mock('@octokit/rest', () => ({ Octokit: vi.fn().mockImplementation(function () { return kitMock; }) }));

import { GitHubProvider } from '../src/github.js';

const repo = { installationId: '1', repoId: '9', repoFullName: 'thiagotigaz/claudedvan', defaultBranch: 'main' };
const OWNER = { login: 'thiagotigaz', type: 'User' };
const APP = { login: 'mergecrew[bot]', type: 'Bot' };
const STRANGER = { login: 'stranger', type: 'User' };

const gh = () =>
  new GitHubProvider({
    appId: '1',
    privateKey: 'TEST',
    trustPolicy: { appBotLogin: 'mergecrew[bot]', cache: new Map() },
  });

beforeEach(() => {
  state.pr = null;
  state.events = [];
  state.roles = { thiagotigaz: 'admin' };
  state.failPermission = false;
  state.failPr = false;
});

describe('assertPullRequestEligible', () => {
  it("allows mergecrew's own PRs (Reviewer path) and the owner's", async () => {
    state.pr = { user: APP, author_association: 'NONE', labels: [] };
    await expect(gh().assertPullRequestEligible(repo, 12)).resolves.toBeUndefined();
    state.pr = { user: OWNER, author_association: 'OWNER', labels: [] };
    await expect(gh().assertPullRequestEligible(repo, 13)).resolves.toBeUndefined();
  });

  it('refuses a fork PR from a stranger without the label', async () => {
    state.pr = { user: STRANGER, author_association: 'FIRST_TIME_CONTRIBUTOR', labels: [] };
    await expect(gh().assertPullRequestEligible(repo, 14)).rejects.toThrow(/pull request #14 is not eligible/);
  });

  it('allows a stranger PR the owner labeled, refuses one the stranger labeled', async () => {
    state.pr = { user: STRANGER, author_association: 'NONE', labels: [{ name: 'mergecrew:ready' }] };
    state.events = [{ event: 'labeled', label: { name: 'mergecrew:ready' }, actor: OWNER }];
    await expect(gh().assertPullRequestEligible(repo, 15)).resolves.toBeUndefined();
    state.events = [{ event: 'labeled', label: { name: 'mergecrew:ready' }, actor: STRANGER }];
    await expect(gh().assertPullRequestEligible(repo, 15)).rejects.toThrow(/not eligible/);
  });

  it('fails closed on API errors', async () => {
    state.pr = { user: OWNER, author_association: 'OWNER', labels: [] };
    state.failPermission = true;
    await expect(gh().assertPullRequestEligible(repo, 16)).rejects.toThrow(/not eligible/);
    state.failPermission = false;
    state.failPr = true;
    await expect(gh().assertPullRequestEligible(repo, 17)).rejects.toThrow(/not eligible/);
  });
});
