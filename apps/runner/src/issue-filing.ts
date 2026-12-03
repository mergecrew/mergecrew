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
  /** Issues this run filed in earlier steps. */
  countFiled: () => Promise<number>;
}): IssueFilingPolicy {
  let before: Promise<number> | null = null;
  let thisStep = 0;
  return {
    maxPerRun: opts.maxPerRun,
    proposedLabel: opts.proposedLabel,
    approvalLabel: opts.approvalLabel,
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

/** The run's issue-filing policy from the project's tracker config. */
export function issueFilingPolicyForRun(
  organizationId: string,
  runId: string,
  trackerConfig: unknown,
): IssueFilingPolicy {
  const settings = issueIntakeSettings(trackerConfig);
  return createIssueFilingPolicy({
    maxPerRun: settings.maxIssuesPerRun,
    proposedLabel: settings.proposedLabel,
    approvalLabel: settings.approvalLabel,
    countFiled: () => countIssuesFiled(organizationId, runId),
  });
}
