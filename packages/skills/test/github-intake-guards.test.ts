/**
 * Trusted-only intake outside the tracker adapter:
 *  - PR skills (comment / revert) check PR eligibility first;
 *  - web skills can't fetch GitHub issue / PR / discussion content.
 */
import { describe, expect, it, vi } from 'vitest';
import { stockSkills } from '../src/catalog.js';
import { EgressBlocked, isGitHubDiscussionContentUrl, recordAndAssertEgress } from '../src/egress-policy.js';

const skill = (name: string) => stockSkills.find((s) => s.name === name)!;
const repoMeta = {
  connectedRepo: { installationId: '1', repoFullName: 'thiagotigaz/claudedvan', defaultBranch: 'main' },
  branch: 'mergecrew/run-1',
};

describe('PR skills check eligibility before acting', () => {
  function vcs(eligible: boolean) {
    return {
      assertPullRequestEligible: vi.fn(async (_r: unknown, n: number) => {
        if (!eligible) throw new Error(`pull request #${n} is not eligible for mergecrew`);
      }),
      commentOnPullRequest: vi.fn(async () => {}),
      revertPullRequest: vi.fn(async () => ({ revertPrNumber: 99 })),
    };
  }
  const ctx = (v: any) => ({ adapters: { vcs: v }, config: { repoMeta } }) as any;

  it('refuses an ineligible (outside contributor) PR', async () => {
    const v = vcs(false);
    await expect(skill('repo.git.comment_pr').execute({ number: 5, body: 'hi' }, ctx(v))).rejects.toThrow(/not eligible/);
    await expect(skill('repo.git.revert_pr').execute({ number: 5 }, ctx(v))).rejects.toThrow(/not eligible/);
    expect(v.commentOnPullRequest).not.toHaveBeenCalled();
    expect(v.revertPullRequest).not.toHaveBeenCalled();
  });

  it('acts on an eligible PR (e.g. mergecrew-authored)', async () => {
    const v = vcs(true);
    await skill('repo.git.comment_pr').execute({ number: 6, body: 'LGTM' }, ctx(v));
    expect(v.assertPullRequestEligible).toHaveBeenCalledWith(repoMeta.connectedRepo, 6);
    expect(v.commentOnPullRequest).toHaveBeenCalledWith(repoMeta.connectedRepo, 6, 'LGTM');
  });
});

describe('web egress refuses GitHub issue / PR / discussion content', () => {
  it.each([
    'https://github.com/thiagotigaz/claudedvan/issues/3',
    'https://github.com/thiagotigaz/claudedvan/issues',
    'https://github.com/thiagotigaz/claudedvan/pull/7',
    'https://github.com/thiagotigaz/claudedvan/pull/7.diff',
    'https://github.com/thiagotigaz/claudedvan/pulls',
    'https://github.com/thiagotigaz/claudedvan/discussions/1',
    'https://www.github.com/thiagotigaz/claudedvan/issues/3',
    'https://api.github.com/repos/thiagotigaz/claudedvan/issues/3/comments',
    'https://api.github.com/repos/thiagotigaz/claudedvan/pulls/7',
    'https://api.github.com/search/issues?q=repo:thiagotigaz/claudedvan',
    'https://api.github.com/graphql',
  ])('blocks %s', async (url) => {
    expect(isGitHubDiscussionContentUrl(new URL(url))).toBe(true);
    const emit = vi.fn(async () => {});
    await expect(recordAndAssertEgress(url, { egressAllowlist: ['*'], emit } as any, 'web.fetch_url')).rejects.toBeInstanceOf(
      EgressBlocked,
    );
    expect(emit).toHaveBeenCalledWith(
      'egress.checked',
      expect.objectContaining({ decision: 'blocked', reason: 'github_untrusted_content' }),
    );
  });

  it.each([
    'https://github.com/thiagotigaz/claudedvan',
    'https://github.com/thiagotigaz/claudedvan/blob/main/README.md',
    'https://api.github.com/repos/thiagotigaz/claudedvan/contents/README.md',
    'https://raw.githubusercontent.com/thiagotigaz/claudedvan/main/README.md',
    'https://example.com/issues/3',
  ])('leaves %s alone', (url) => {
    expect(isGitHubDiscussionContentUrl(new URL(url))).toBe(false);
  });
});
