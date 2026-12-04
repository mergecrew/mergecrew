import { Octokit } from '@octokit/rest';
import {
  GitHubTrustGate,
  IneligibleGitHubItemError,
  type GitHubIssueEvent,
  type TrustCache,
} from '@mergecrew/domain';
import type {
  CreateIssueInput,
  Issue,
  IssueDetail,
  ListIssuesQuery,
  RawGitHubIssue,
  TrackerProvider,
} from './types.js';

interface GitHubIssuesConfig {
  installationToken: string;
  repoFullName: string;
  /** Trusted-only intake approval label (default `mergecrew:ready`). */
  approvalLabel?: string | null;
  /** The App's bot login (default `${GITHUB_APP_SLUG ?? 'mergecrew'}[bot]`). */
  appBotLogin?: string | null;
  /** Share across the steps of a run so permission lookups are cached per run. */
  trustCache?: TrustCache;
  /** Overridable in tests. */
  octokit?: Octokit;
}

/** Pages of 100 scanned by list_issues before giving up on finding `max` eligible issues. */
const MAX_LIST_PAGES = 5;

/**
 * GitHub Issues tracker with trusted-only intake: every issue handed to
 * an agent (list, get, comment) must pass `GitHubTrustGate` — opened by
 * someone with write access (or the App itself), or approved with the
 * project's label by such a person. Comments from untrusted authors are
 * hidden. Any API error while checking makes the issue ineligible.
 */
export class GitHubIssuesProvider implements TrackerProvider {
  readonly id = 'github-issues' as const;
  private kit: Octokit;
  private owner: string;
  private name: string;
  readonly trust: GitHubTrustGate;

  constructor(private cfg: GitHubIssuesConfig) {
    this.kit = cfg.octokit ?? new Octokit({ auth: cfg.installationToken });
    const [owner, name] = cfg.repoFullName.split('/');
    if (!owner || !name) throw new Error(`bad repoFullName ${cfg.repoFullName}`);
    this.owner = owner;
    this.name = name;
    this.trust = new GitHubTrustGate(
      {
        getPermission: async (login) => {
          const r = await this.kit.request(
            'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
            {
              owner: this.owner,
              repo: this.name,
              username: login,
            },
          );
          const d = r.data as { role_name?: string | null; permission?: string | null };
          return d.role_name ?? d.permission ?? null;
        },
        listIssueEvents: async (number) =>
          (await this.kit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/events', {
            owner: this.owner,
            repo: this.name,
            issue_number: number,
            per_page: 100,
          })) as GitHubIssueEvent[],
      },
      { approvalLabel: cfg.approvalLabel, appBotLogin: cfg.appBotLogin },
      cfg.trustCache,
    );
  }

  async listIssues(q: ListIssuesQuery): Promise<Issue[]> {
    const max = Math.max(1, Math.min(q.max ?? 50, 100));
    const out: Issue[] = [];
    for (let page = 1; page <= MAX_LIST_PAGES && out.length < max; page++) {
      const r = await this.kit.issues.listForRepo({
        owner: this.owner,
        repo: this.name,
        state: q.status === 'closed' ? 'closed' : 'open',
        per_page: 100,
        page,
      });
      for (const i of r.data as any[]) {
        if (i.pull_request) continue;
        const e = await this.trust.eligibility(i);
        if (!e.eligible) continue;
        out.push({ ...toIssue(i), trustedVia: e.via });
        if (out.length >= max) break;
      }
      if (r.data.length < 100) break;
    }
    return out;
  }

  /** Throws `IneligibleGitHubItemError` unless the issue passes intake. */
  private async eligibleIssue(id: string): Promise<{ raw: any; via: 'author' | 'approval_label' }> {
    const number = Number(id);
    if (!Number.isInteger(number) || number <= 0) throw new Error(`bad issue id ${id}`);
    let raw: any;
    try {
      raw = (
        await this.kit.issues.get({ owner: this.owner, repo: this.name, issue_number: number })
      ).data;
    } catch {
      // Fail-closed: can't read it → can't vouch for it.
      throw new IneligibleGitHubItemError('issue', id, this.trust.approvalLabel);
    }
    const e = await this.trust.eligibility(raw);
    if (!e.eligible)
      throw new IneligibleGitHubItemError(
        raw.pull_request ? 'pull request' : 'issue',
        id,
        this.trust.approvalLabel,
      );
    return { raw, via: e.via };
  }

  async getIssue(id: string): Promise<IssueDetail> {
    const { raw, via } = await this.eligibleIssue(id);
    let comments: any[];
    try {
      comments = await this.kit.paginate(this.kit.issues.listComments, {
        owner: this.owner,
        repo: this.name,
        issue_number: Number(id),
        per_page: 100,
      });
    } catch {
      comments = [];
    }
    const f = await this.trust.filterComments(comments);
    return {
      ...toIssue(raw),
      trustedVia: via,
      comments: f.comments.map((c: any) => ({
        author: c.user?.login ?? '',
        body: c.body ?? '',
        createdAt: c.created_at,
      })),
      hiddenComments: f.hidden,
      ...(f.note ? { note: f.note } : {}),
    };
  }

  /**
   * Every open issue (not pull requests), up to `maxPages` pages of 100;
   * `complete` is false when there were more. NOT trust-filtered. Used
   * to see which issues are still open when checking dependencies.
   */
  async listOpenIssuesRaw(maxPages = 10): Promise<{ issues: RawGitHubIssue[]; complete: boolean }> {
    const issues: RawGitHubIssue[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const r = await this.kit.issues.listForRepo({
        owner: this.owner,
        repo: this.name,
        state: 'open',
        per_page: 100,
        page,
      });
      const data = r.data as RawGitHubIssue[];
      for (const i of data) if (!i.pull_request) issues.push(i);
      if (data.length < 100) return { issues, complete: true };
    }
    return { issues, complete: false };
  }

  /**
   * Issues (not pull requests) updated at or after `since`, any state,
   * least recently updated first (so a caller can resume after a full
   * page). One request; NOT trust-filtered: the
   * caller gates each issue (see `issueQueueVerdict` in
   * `@mergecrew/domain`) before acting on it.
   */
  async listIssuesUpdatedSince(since: Date, perPage = 100): Promise<RawGitHubIssue[]> {
    const r = await this.kit.issues.listForRepo({
      owner: this.owner,
      repo: this.name,
      state: 'all',
      sort: 'updated',
      direction: 'asc',
      since: since.toISOString(),
      per_page: Math.max(1, Math.min(perPage, 100)),
    });
    return (r.data as RawGitHubIssue[]).filter((i) => !i.pull_request);
  }

  /**
   * The issue as it is now, NOT trust-filtered. Null when it is gone
   * (404 / 410), is a pull request, or now lives in another repo (a
   * transferred issue redirects there). Other API errors throw.
   */
  async getIssueRaw(number: number): Promise<RawGitHubIssue | null> {
    let data: any;
    try {
      data = (
        await this.kit.issues.get({ owner: this.owner, repo: this.name, issue_number: number })
      ).data;
    } catch (err: any) {
      if (err?.status === 404 || err?.status === 410) return null;
      throw err;
    }
    if (!data || data.pull_request) return null;
    const repoUrl = String(data.repository_url ?? '').toLowerCase();
    if (repoUrl && !repoUrl.endsWith(`/repos/${this.owner}/${this.name}`.toLowerCase()))
      return null;
    return data as RawGitHubIssue;
  }

  async listOpenIssueTitles(max = 100): Promise<Array<{ id: string; title: string }>> {
    const r = await this.kit.issues.listForRepo({
      owner: this.owner,
      repo: this.name,
      state: 'open',
      sort: 'created',
      direction: 'desc',
      per_page: Math.max(1, Math.min(max, 100)),
    });
    return (r.data as any[])
      .filter((i) => !i.pull_request)
      .map((i) => ({ id: String(i.number), title: String(i.title ?? '') }));
  }

  async createIssue(input: CreateIssueInput): Promise<Issue> {
    const r = await this.kit.issues.create({
      owner: this.owner,
      repo: this.name,
      title: input.title,
      body: input.body,
      labels: input.labels,
    });
    return {
      id: String(r.data.number),
      title: r.data.title,
      body: r.data.body ?? '',
      status: r.data.state,
      url: r.data.html_url,
      labels: input.labels ?? [],
      createdAt: r.data.created_at,
      author: r.data.user?.login,
    };
  }

  /**
   * Post a comment as the App and return its id. No trust check: for the
   * issue sync's own run-status comments on issues it already queued.
   */
  async postComment(number: number, body: string): Promise<{ id: number }> {
    const r = await this.kit.issues.createComment({
      owner: this.owner,
      repo: this.name,
      issue_number: number,
      body,
    });
    return { id: r.data.id };
  }

  /**
   * Put `label` on the issue. Idempotent: adding a label the issue
   * already has changes nothing. A label the repo doesn't have yet is
   * created first when GitHub refuses it (GitHub usually creates it on
   * its own). No trust check: for the issue sync's in-progress label.
   */
  async addLabel(number: number, label: string): Promise<void> {
    const add = () =>
      this.kit.issues.addLabels({
        owner: this.owner,
        repo: this.name,
        issue_number: number,
        labels: [label],
      });
    try {
      await add();
    } catch (err: any) {
      if (err?.status !== 404 && err?.status !== 422) throw err;
      try {
        await this.kit.issues.createLabel({
          owner: this.owner,
          repo: this.name,
          name: label,
          color: 'fbca04',
        });
      } catch (createErr: any) {
        // 422: it exists after all (or was created meanwhile).
        if (createErr?.status !== 422) throw createErr;
      }
      await add();
    }
  }

  /** Take `label` off the issue. A label it doesn't carry (404) is fine. */
  async removeLabel(number: number, label: string): Promise<void> {
    try {
      await this.kit.issues.removeLabel({
        owner: this.owner,
        repo: this.name,
        issue_number: number,
        name: label,
      });
    } catch (err: any) {
      if (err?.status !== 404 && err?.status !== 410) throw err;
    }
  }

  /** Replace the body of a comment the App posted. Throws on 404 (deleted). */
  async editComment(commentId: number, body: string): Promise<void> {
    await this.kit.issues.updateComment({
      owner: this.owner,
      repo: this.name,
      comment_id: commentId,
      body,
    });
  }

  /**
   * When pull request `number` of this repo was merged (ISO time), or
   * null when it is open, closed unmerged or gone. Read through the
   * issues endpoint, so the issues-scoped token is enough.
   */
  async pullRequestMergedAt(number: number): Promise<string | null> {
    let data: any;
    try {
      data = (
        await this.kit.issues.get({ owner: this.owner, repo: this.name, issue_number: number })
      ).data;
    } catch (err: any) {
      if (err?.status === 404 || err?.status === 410) return null;
      throw err;
    }
    const mergedAt = data?.pull_request?.merged_at;
    return typeof mergedAt === 'string' && mergedAt ? mergedAt : null;
  }

  /** Close an issue as completed, with a comment saying why. Already closed: no-op. */
  async closeIssueAsCompleted(number: number, comment: string): Promise<void> {
    const current = (
      await this.kit.issues.get({ owner: this.owner, repo: this.name, issue_number: number })
    ).data;
    if (current?.state !== 'open' || current?.pull_request) return;
    await this.kit.issues.createComment({
      owner: this.owner,
      repo: this.name,
      issue_number: number,
      body: comment,
    });
    await this.kit.issues.update({
      owner: this.owner,
      repo: this.name,
      issue_number: number,
      state: 'closed',
      state_reason: 'completed',
    });
  }

  async commentIssue(id: string, body: string): Promise<void> {
    await this.eligibleIssue(id);
    await this.kit.issues.createComment({
      owner: this.owner,
      repo: this.name,
      issue_number: Number(id),
      body,
    });
  }
}

function toIssue(i: any): Issue {
  return {
    id: String(i.number),
    title: i.title,
    body: i.body ?? '',
    status: i.state,
    url: i.html_url,
    labels: (i.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)),
    createdAt: i.created_at,
    author: i.user?.login,
  };
}
