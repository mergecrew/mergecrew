import type { DeployRefs } from './types.js';

const SHA_LIKE = /^[0-9a-f]{7,40}$/i;

/**
 * Branch and SHA for URL placeholders. Callers that know both pass
 * `refs`; otherwise the single `ref` fills `${sha}` when it looks like a
 * commit hash and `${branch}` when it doesn't.
 */
export function refsForUrl(ref: string, refs?: DeployRefs): { branch: string; sha: string } {
  const shaLike = SHA_LIKE.test(ref);
  return {
    branch: refs?.branch ?? (shaLike ? '' : ref),
    sha: refs?.sha ?? (shaLike ? ref : ''),
  };
}

/** Fill `${branch}` and `${sha}` in a deploy URL pattern. */
export function renderUrlPattern(pattern: string, refs: { branch: string; sha: string }): string {
  return pattern.replace(/\$\{branch\}/g, refs.branch).replace(/\$\{sha\}/g, refs.sha);
}
