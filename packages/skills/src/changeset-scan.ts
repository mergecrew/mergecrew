import { gitAddedLines } from '@mergecrew/adapters-vcs';
import { scanText, scanValue, type SecretFinding } from './secret-scanner.js';

/**
 * Outbound secret scan before a changeset is pushed and its PR opened:
 * PR title + body, the branch name, and every added line of the diff of
 * `<branch>` against `origin/<baseBranch>`. Fails closed: a diff that
 * can't be read is a finding. Shared by the runner (every push) and the
 * API (a person opening a PR for a blocked changeset).
 */
export async function scanChangesetBeforePush(opts: {
  workspacePath: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
}): Promise<SecretFinding[]> {
  const findings: SecretFinding[] = [
    ...scanValue({ title: opts.title, body: opts.body, branch: opts.branch }, 'pr'),
  ];
  let added: string;
  try {
    added = await gitAddedLines(opts.workspacePath, opts.baseBranch, opts.branch);
  } catch {
    // If we cannot see the diff we cannot vouch for it.
    return [...findings, { kind: 'diff_unavailable', location: 'diff' }];
  }
  findings.push(...scanText(added, 'diff'));
  return findings;
}
