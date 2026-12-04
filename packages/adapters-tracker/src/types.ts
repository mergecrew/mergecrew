export interface Issue {
  id: string;
  title: string;
  body?: string;
  status?: string;
  url?: string;
  labels: string[];
  createdAt: string;
  /** Issue author's login (GitHub Issues). */
  author?: string;
  /**
   * Why a GitHub issue was allowed through trusted-only intake: opened by
   * a maintainer (`author`) or approved with the label (`approval_label`).
   */
  trustedVia?: 'author' | 'approval_label';
}

export interface IssueComment {
  author: string;
  body: string;
  createdAt: string;
}

export interface IssueDetail extends Issue {
  /** Only comments from trusted authors (see `@mergecrew/domain` github-trust). */
  comments: IssueComment[];
  hiddenComments: number;
  /** e.g. "3 comments from other users hidden". */
  note?: string;
}

/** The GitHub REST issue fields the issue sync reads. */
export interface RawGitHubIssue {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  html_url: string;
  user?: { login?: string | null; type?: string | null } | null;
  author_association?: string | null;
  labels?: Array<string | { name?: string | null }> | null;
  assignee?: { login?: string | null; type?: string | null } | null;
  assignees?: Array<{ login?: string | null; type?: string | null }> | null;
  pull_request?: unknown;
  updated_at?: string;
  milestone?: { title?: string | null } | null;
}

export interface ListIssuesQuery {
  status?: string;
  max?: number;
}

export interface CreateIssueInput {
  title: string;
  body: string;
  labels?: string[];
}

export interface TrackerProvider {
  readonly id: 'linear' | 'github-issues';
  listIssues(q: ListIssuesQuery): Promise<Issue[]>;
  /** Single issue with its (trusted) comments; not every tracker supports it. */
  getIssue?(id: string): Promise<IssueDetail>;
  createIssue(input: CreateIssueInput): Promise<Issue>;
  /**
   * Numbers and titles of open issues (newest first, one page), for
   * duplicate checks before filing. Not trust-filtered: titles must not
   * be shown to agents.
   */
  listOpenIssueTitles?(max?: number): Promise<Array<{ id: string; title: string }>>;
  commentIssue(id: string, body: string): Promise<void>;
}
