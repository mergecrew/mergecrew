/**
 * The in-progress label calls on the real GitHubIssuesProvider, with a
 * fake GitHub (Octokit) behind it. Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { GitHubIssuesProvider } from '@mergecrew/adapters-tracker';

function fakeGitHub(opts: { labelExists?: boolean; onIssue?: string[] } = {}) {
  const repoLabels = new Set(opts.labelExists === false ? [] : ['mergecrew:in-progress']);
  const onIssue = new Set(opts.onIssue ?? []);
  const calls: string[] = [];
  const kit: any = {
    issues: {
      // Stricter than GitHub, which usually creates a missing label on
      // its own: refusing it exercises the create-then-retry path.
      addLabels: async ({ labels }: { labels: string[] }) => {
        calls.push('add');
        for (const l of labels) {
          if (!repoLabels.has(l)) throw Object.assign(new Error('Validation Failed'), { status: 422 });
          onIssue.add(l);
        }
        return { data: [] };
      },
      createLabel: async ({ name }: { name: string }) => {
        calls.push('create');
        if (repoLabels.has(name)) throw Object.assign(new Error('already_exists'), { status: 422 });
        repoLabels.add(name);
        return { data: {} };
      },
      removeLabel: async ({ name }: { name: string }) => {
        calls.push('remove');
        if (!onIssue.has(name)) throw Object.assign(new Error('Label does not exist'), { status: 404 });
        onIssue.delete(name);
        return { data: [] };
      },
    },
  };
  const client = new GitHubIssuesProvider({
    installationToken: 'unused',
    repoFullName: 'acme/widgets',
    appBotLogin: 'mergecrew[bot]',
    octokit: kit,
  });
  return { client, calls, onIssue, repoLabels };
}

describe('in-progress label calls', () => {
  it('adds the label, idempotently', async () => {
    const gh = fakeGitHub();
    await gh.client.addLabel(5, 'mergecrew:in-progress');
    await gh.client.addLabel(5, 'mergecrew:in-progress');
    expect(gh.calls).toEqual(['add', 'add']);
    expect([...gh.onIssue]).toEqual(['mergecrew:in-progress']);
  });

  it('creates the label when the repo refuses one it does not have, then adds it', async () => {
    const gh = fakeGitHub({ labelExists: false });
    await gh.client.addLabel(5, 'mergecrew:in-progress');
    expect(gh.calls).toEqual(['add', 'create', 'add']);
    expect(gh.repoLabels.has('mergecrew:in-progress')).toBe(true);
    expect(gh.onIssue.has('mergecrew:in-progress')).toBe(true);
  });

  it('removing a label the issue no longer has is fine', async () => {
    const gh = fakeGitHub({ onIssue: ['mergecrew:in-progress'] });
    await gh.client.removeLabel(5, 'mergecrew:in-progress');
    await gh.client.removeLabel(5, 'mergecrew:in-progress');
    expect(gh.calls).toEqual(['remove', 'remove']);
    expect(gh.onIssue.size).toBe(0);
  });

  it('other errors still surface', async () => {
    const gh = fakeGitHub();
    const kit = (gh.client as unknown as { kit: any }).kit;
    kit.issues.removeLabel = async () => {
      throw Object.assign(new Error('Server Error'), { status: 502 });
    };
    await expect(gh.client.removeLabel(5, 'x')).rejects.toMatchObject({ status: 502 });
  });
});
