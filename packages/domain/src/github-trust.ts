/**
 * Trusted-only intake for GitHub content (issues, pull requests,
 * comments) that reaches agents.
 *
 * A public repo lets anyone open issues, comment, and open fork PRs.
 * Agents act on what they read, so only content vouched for by someone
 * who can already change the repo is fed to them:
 *
 *   (a) trusted author: the author has admin, maintain or write
 *       permission on the repo
 *       (GET /repos/{o}/{r}/collaborators/{user}/permission), or is the
 *       mergecrew GitHub App's own bot user;
 *   (b) trusted approval: the item carries the approval label (default
 *       `mergecrew:ready`, configurable per project) AND the most recent
 *       `labeled` event for that label was performed by an actor who
 *       passes (a). A label added by anyone else doesn't count, and a
 *       removed label stops counting.
 *
 * Comments are shown only when their author passes (a); the rest are
 * replaced by a "N comments from other users hidden" note.
 *
 * Fail-closed: any API error while checking makes the item (or comment)
 * ineligible.
 */

export const DEFAULT_APPROVAL_LABEL = 'mergecrew:ready';

/** Repo roles that count as "can already change the repo". */
const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);

/**
 * `author_association` values that can't belong to someone with write
 * access (those are OWNER / MEMBER / COLLABORATOR). Used only to skip
 * the permission call for obvious strangers; never to grant trust.
 */
const OUTSIDER_ASSOCIATIONS = new Set(['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN']);

export interface GitHubActor {
  login?: string | null;
  type?: string | null;
}

export interface GitHubIssueEvent {
  event?: string | null;
  label?: { name?: string | null } | null;
  actor?: GitHubActor | null;
  created_at?: string | null;
}

/** The two GitHub calls the gate needs; adapters back them with Octokit. */
export interface GitHubTrustApi {
  /** Repo role for `login`: GitHub's `role_name` (or legacy `permission`). Throws on API errors. */
  getPermission(login: string): Promise<string | null>;
  /** All events of issue/PR `number`, oldest first. Throws on API errors. */
  listIssueEvents(number: number): Promise<GitHubIssueEvent[]>;
}

export interface GitHubTrustPolicy {
  /** Label a trusted user applies to approve outside content. */
  approvalLabel?: string | null;
  /** The App's bot login, e.g. `mergecrew[bot]`. */
  appBotLogin?: string | null;
}

export interface TrustCheckable {
  number: number;
  user?: GitHubActor | null;
  author_association?: string | null;
  labels?: Array<string | { name?: string | null }> | null;
}

export type Eligibility =
  | { eligible: true; via: 'author' | 'approval_label' }
  | { eligible: false; reason: 'untrusted_author' | 'check_failed' };

/** Per-run cache of login → passes (a). Share it across steps of one run. */
export type TrustCache = Map<string, Promise<boolean>>;

export class IneligibleGitHubItemError extends Error {
  readonly code = 'GITHUB_ITEM_NOT_TRUSTED';
  constructor(kind: 'issue' | 'pull request', number: number | string, approvalLabel: string) {
    super(
      `${kind} #${number} is not eligible for mergecrew: it was not opened by a repo maintainer and does not carry the "${approvalLabel}" label applied by one`,
    );
    this.name = 'IneligibleGitHubItemError';
  }
}

export function appBotLoginFromEnv(env: Record<string, string | undefined> = process.env): string {
  const slug = (env.GITHUB_APP_SLUG ?? '').trim() || 'mergecrew';
  return `${slug}[bot]`;
}

/** Normalize a configured approval label; blank → default. */
export function approvalLabelOrDefault(label: unknown): string {
  return typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_APPROVAL_LABEL;
}

/** GitHub label names: 1–50 chars; we also refuse commas and control chars. */
export function isValidApprovalLabel(label: unknown): boolean {
  if (typeof label !== 'string') return false;
  const t = label.trim();
  // eslint-disable-next-line no-control-regex
  return t.length >= 1 && t.length <= 50 && !/[,\u0000-\u001f]/.test(t);
}

function labelNames(labels: TrustCheckable['labels']): string[] {
  return (labels ?? [])
    .map((l) => (typeof l === 'string' ? l : (l?.name ?? '')))
    .filter((n): n is string => typeof n === 'string' && n.length > 0);
}

export class GitHubTrustGate {
  readonly approvalLabel: string;
  private readonly appBotLogin: string;

  constructor(
    private readonly api: GitHubTrustApi,
    policy: GitHubTrustPolicy = {},
    private readonly cache: TrustCache = new Map(),
  ) {
    this.approvalLabel = approvalLabelOrDefault(policy.approvalLabel);
    this.appBotLogin = (policy.appBotLogin ?? appBotLoginFromEnv()).toLowerCase();
  }

  /** (a): write+ on the repo, or the App's own bot. Fail-closed. */
  async isTrustedActor(user: GitHubActor | null | undefined, association?: string | null): Promise<boolean> {
    const login = user?.login?.trim();
    if (!login) return false;
    if (user?.type === 'Bot' || login.endsWith('[bot]')) {
      return login.toLowerCase() === this.appBotLogin;
    }
    if (association && OUTSIDER_ASSOCIATIONS.has(association.toUpperCase())) return false;
    const key = login.toLowerCase();
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.api
        .getPermission(login)
        .then((role) => WRITE_ROLES.has(String(role ?? '').toLowerCase()))
        .catch(() => false);
      this.cache.set(key, hit);
    }
    return hit;
  }

  /** True when `user` is the mergecrew App's own bot. */
  isAppBot(user: GitHubActor | null | undefined): boolean {
    const login = user?.login?.trim().toLowerCase();
    return !!login && login === this.appBotLogin;
  }

  /** True when the item carries the approval label right now. */
  hasApprovalLabel(item: Pick<TrustCheckable, 'labels'>): boolean {
    const want = this.approvalLabel.toLowerCase();
    return labelNames(item.labels).some((n) => n.toLowerCase() === want);
  }

  /**
   * Who applied the approval label most recently, when it is on the
   * item now. Null when it isn't, when no `labeled` event is found, or
   * on any API error (fail-closed).
   */
  async approvalLabeler(item: Pick<TrustCheckable, 'number' | 'labels'>): Promise<GitHubActor | null> {
    if (!this.hasApprovalLabel(item)) return null;
    const want = this.approvalLabel.toLowerCase();
    let events: GitHubIssueEvent[];
    try {
      events = await this.api.listIssueEvents(item.number);
    } catch {
      return null;
    }
    let last: GitHubIssueEvent | undefined;
    for (const e of events) {
      if (e?.event === 'labeled' && (e.label?.name ?? '').toLowerCase() === want) last = e;
    }
    return last?.actor ?? null;
  }

  /**
   * (b): the approval label is on the item now, and the latest
   * `labeled` event for it was by a trusted actor. Fail-closed.
   */
  async hasTrustedApproval(item: Pick<TrustCheckable, 'number' | 'labels'>): Promise<boolean> {
    const actor = await this.approvalLabeler(item);
    if (!actor) return false;
    return this.isTrustedActor(actor);
  }

  async eligibility(item: TrustCheckable): Promise<Eligibility> {
    try {
      if (await this.isTrustedActor(item.user, item.author_association)) return { eligible: true, via: 'author' };
      if (await this.hasTrustedApproval(item)) return { eligible: true, via: 'approval_label' };
      return { eligible: false, reason: 'untrusted_author' };
    } catch {
      return { eligible: false, reason: 'check_failed' };
    }
  }

  /** Keep only comments whose author passes (a). */
  async filterComments<T extends { user?: GitHubActor | null; author_association?: string | null }>(
    comments: T[],
  ): Promise<{ comments: T[]; hidden: number; note: string | null }> {
    const kept: T[] = [];
    for (const c of comments) {
      if (await this.isTrustedActor(c.user, c.author_association)) kept.push(c);
    }
    const hidden = comments.length - kept.length;
    return {
      comments: kept,
      hidden,
      note: hidden > 0 ? `${hidden} comment${hidden === 1 ? '' : 's'} from other users hidden` : null,
    };
  }
}
