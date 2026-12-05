import { withTenant } from '@mergecrew/db';
import { issueIntakeSettings } from '@mergecrew/domain';
import type { IssueFilingPolicy } from '@mergecrew/skills';

/**
 * The per-run cap on `tracker.create_issue`. A run may file at most
 * `maxPerRun` issues (project tracker config `maxIssuesPerRun`, default
 * 5) across all its steps. Issues filed by earlier steps are counted
 * from `tool_calls` once per step; this step's own filings are counted
 * in memory, so parallel tool calls in one turn can't overshoot.
 * Failed or refused filings (duplicates, errors) give their slot back.
 */
export function createIssueFilingPolicy(opts: {
  maxPerRun: number;
  proposedLabel: string;
  approvalLabel: string;
  /** Also applied to every issue filed (backlog mode with `queueBacklogIssues` on). */
  queueLabel?: string;
  /** Issues this run filed in earlier steps. */
  countFiled: () => Promise<number>;
}): IssueFilingPolicy {
  let before: Promise<number> | null = null;
  let thisStep = 0;
  return {
    maxPerRun: opts.maxPerRun,
    proposedLabel: opts.proposedLabel,
    approvalLabel: opts.approvalLabel,
    ...(opts.queueLabel ? { queueLabel: opts.queueLabel } : {}),
    async reserve() {
      before ??= opts.countFiled().catch(() => opts.maxPerRun);
      const filed = await before;
      if (filed + thisStep >= opts.maxPerRun) return false;
      thisStep++;
      return true;
    },
    release() {
      if (thisStep > 0) thisStep--;
    },
  };
}

/** Issues filed by `tracker.create_issue` in this run so far (successful calls only). */
export function countIssuesFiled(organizationId: string, runId: string): Promise<number> {
  return withTenant(organizationId, (tx) =>
    tx.toolCall.count({
      where: {
        skillName: 'tracker.create_issue',
        isError: false,
        step: { workflowRun: { dailyRunId: runId } },
      },
    }),
  );
}

/**
 * The run's issue-filing policy from the project's tracker config. A
 * backlog-mode step of a project with `queueBacklogIssues` on also puts
 * the approval label on what it files, so the issue sync queues it;
 * every other step only ever adds the proposed label.
 */
export function issueFilingPolicyForRun(
  organizationId: string,
  runId: string,
  trackerConfig: unknown,
  opts: { backlogMode?: boolean } = {},
): IssueFilingPolicy {
  const settings = issueIntakeSettings(trackerConfig);
  const queue = opts.backlogMode === true && settings.queueBacklogIssues;
  return createIssueFilingPolicy({
    maxPerRun: settings.maxIssuesPerRun,
    proposedLabel: settings.proposedLabel,
    approvalLabel: settings.approvalLabel,
    ...(queue ? { queueLabel: settings.approvalLabel } : {}),
    countFiled: () => countIssuesFiled(organizationId, runId),
  });
}
