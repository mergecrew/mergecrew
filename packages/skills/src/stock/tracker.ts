import { findSimilarIssue, ValidationError } from '@mergecrew/domain';
import type { AnySkill } from '../types.js';

/**
 * Tracker skills. For GitHub Issues the adapter enforces trusted-only
 * intake (`@mergecrew/domain` github-trust): list/get/comment only see
 * issues opened by a repo maintainer (or the mergecrew App), or approved
 * with the project's label (default `mergecrew:ready`) by a maintainer.
 * Comments from anyone else are hidden.
 */

const trackerListIssues: AnySkill = {
  name: 'tracker.list_issues',
  description:
    'List issues from the configured tracker (Linear or GitHub Issues). GitHub Issues returns only trusted issues: opened by a repo maintainer or the mergecrew App, or labeled with the approval label by a maintainer.',
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string' },
      max: { type: 'integer' },
    },
    additionalProperties: false,
  },
  sideEffectClass: 'read',
  capabilities: ['tracker.read', 'net.outbound'],
  timeoutMs: 60_000,
  async execute(input: any, ctx) {
    if (!ctx.adapters.tracker) throw new ValidationError('tracker.list_issues: tracker adapter required');
    const issues = await ctx.adapters.tracker.listIssues({ status: input.status, max: input.max ?? 50 });
    return { output: { issues }, brief: `${issues.length} issues` };
  },
};

const trackerGetIssue: AnySkill = {
  name: 'tracker.get_issue',
  description:
    'Read one issue with its comments. Refuses issues that are not trusted (see tracker.list_issues); comments from users without write access are hidden and counted.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
  sideEffectClass: 'read',
  capabilities: ['tracker.read', 'net.outbound'],
  timeoutMs: 60_000,
  async execute(input: any, ctx) {
    const tracker = ctx.adapters.tracker;
    if (!tracker) throw new ValidationError('tracker.get_issue: tracker adapter required');
    if (!tracker.getIssue) throw new ValidationError(`tracker.get_issue: not supported by the ${tracker.id} tracker`);
    const issue = await tracker.getIssue(String(input.id));
    return {
      output: issue,
      brief: `issue ${issue.id}: ${issue.comments.length} comments${issue.hiddenComments ? `, ${issue.hiddenComments} hidden` : ''}`,
    };
  },
};

/**
 * Issue-filing policy the runner hands to `tracker.create_issue` through
 * `ctx.config.issueFiling` (see apps/runner/src/issue-filing.ts).
 */
export interface IssueFilingPolicy {
  /** Most issues one run may file. */
  maxPerRun: number;
  /** Added to every issue an agent files (default `mergecrew:proposed`). */
  proposedLabel: string;
  /**
   * Never applied by agents: only a maintainer approves an issue, except
   * through `queueLabel` below.
   */
  approvalLabel: string;
  /**
   * Also applied to every issue filed (the approval label), so the issue
   * sync queues it. Set only for backlog-mode steps of a project that
   * turned on `queueBacklogIssues`; unset everywhere else.
   */
  queueLabel?: string;
  /** Take one of the run's remaining slots; false when the run is at its cap. */
  reserve(): Promise<boolean>;
  /** Give a slot back (the issue wasn't filed). */
  release(): void;
}

export const ISSUE_TITLE_MAX = 120;
export const ISSUE_BODY_MAX = 4000;

const trackerCreateIssue: AnySkill = {
  name: 'tracker.create_issue',
  description: [
    'File a follow-up issue in the configured tracker: a bug, deferred scope, missing test or doc, or other work outside the current task.',
    'Use this instead of writing BACKLOG / TODO / ROADMAP files in the repo.',
    `Keep it concise and product-level: a short title (max ${ISSUE_TITLE_MAX} characters) and a few sentences on what and why (max ${ISSUE_BODY_MAX} characters).`,
    'The repository may be public: never include secrets, credentials, tokens, keys, infrastructure or hosting details, internal URLs or hostnames, customer data or logs.',
    'Issues you file are labelled for a maintainer to review and are not worked on until a maintainer approves them.',
    'A run may file only a few issues, and an issue whose title matches an open issue is not filed.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: ISSUE_TITLE_MAX },
      body: { type: 'string', maxLength: ISSUE_BODY_MAX },
      labels: { type: 'array', items: { type: 'string' } },
    },
    required: ['title'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_external',
  capabilities: ['tracker.write', 'net.outbound'],
  timeoutMs: 30_000,
  async execute(input: any, ctx) {
    const tracker = ctx.adapters.tracker;
    if (!tracker) throw new ValidationError('tracker.create_issue: tracker adapter required');
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim();
    const body = String(input.body ?? '').trim();
    if (!title) throw new ValidationError('tracker.create_issue: give the issue a title.');
    if (title.length > ISSUE_TITLE_MAX) {
      throw new ValidationError(`tracker.create_issue: keep the title under ${ISSUE_TITLE_MAX} characters.`);
    }
    if (body.length > ISSUE_BODY_MAX) {
      throw new ValidationError(`tracker.create_issue: keep the body under ${ISSUE_BODY_MAX} characters; summarize instead.`);
    }
    const policy = ctx.config?.issueFiling as IssueFilingPolicy | undefined;
    const labels = issueLabels(input.labels, policy);

    if (policy && !(await policy.reserve())) {
      throw new ValidationError(
        `tracker.create_issue: not filed. This run already filed the most issues it may (${policy.maxPerRun}). Mention further follow-ups in your final output instead.`,
      );
    }
    try {
      if (tracker.listOpenIssueTitles) {
        const dup = findSimilarIssue(title, await tracker.listOpenIssueTitles(100));
        if (dup) {
          // Only the number goes back: open issues may come from anyone.
          throw new ValidationError(`tracker.create_issue: not filed. Open issue #${dup.id} already has a similar title.`);
        }
      }
      const issue = await tracker.createIssue({ title, body, labels });
      return { output: issue, brief: `created ${issue.id}` };
    } catch (err) {
      policy?.release();
      throw err;
    }
  },
};

/**
 * Labels for an agent-filed issue: the caller's, minus the approval label
 * (agents never approve work), plus the proposed label, plus the policy's
 * `queueLabel` when it has one (backlog mode with `queueBacklogIssues`).
 */
export function issueLabels(
  raw: unknown,
  policy?: Pick<IssueFilingPolicy, 'approvalLabel' | 'proposedLabel' | 'queueLabel'>,
): string[] | undefined {
  const asked = Array.isArray(raw)
    ? raw.filter((l): l is string => typeof l === 'string' && l.trim() !== '').map((l) => l.trim())
    : [];
  if (!policy) return asked.length > 0 ? asked : undefined;
  const approval = policy.approvalLabel.toLowerCase();
  const proposed = policy.proposedLabel.toLowerCase();
  const kept = asked.filter((l) => l.toLowerCase() !== approval && l.toLowerCase() !== proposed);
  const queue = policy.queueLabel?.trim() ? [policy.queueLabel.trim()] : [];
  return [...new Set([...kept.slice(0, 10 - 1 - queue.length), policy.proposedLabel, ...queue])];
}

const trackerCommentIssue: AnySkill = {
  name: 'tracker.comment_issue',
  description: 'Comment on an issue in the configured tracker. Refuses issues that are not trusted (see tracker.list_issues).',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' }, body: { type: 'string' } },
    required: ['id', 'body'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_external',
  capabilities: ['tracker.write', 'net.outbound'],
  timeoutMs: 30_000,
  async execute(input: any, ctx) {
    if (!ctx.adapters.tracker) throw new ValidationError('tracker.comment_issue: tracker adapter required');
    await ctx.adapters.tracker.commentIssue(input.id, input.body);
    return { output: { ok: true }, brief: `commented ${input.id}` };
  },
};

export const trackerSkills: AnySkill[] = [trackerListIssues, trackerGetIssue, trackerCreateIssue, trackerCommentIssue];
