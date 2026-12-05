import { withTenant } from '@mergecrew/db';
import {
  BACKLOG_MODE,
  BACKLOG_MODE_SKILLS,
  BACKLOG_RUN_TITLE_PENDING,
  backlogIssuesFromToolCalls,
  backlogModeApplies,
  backlogRunTitle,
  INTENT_STATUS_QUEUED,
  issueIntakeSettings,
  type BacklogModeOutput,
} from '@mergecrew/domain';

/**
 * Backlog mode in the runner (see `backlog-mode.ts` in `@mergecrew/domain`).
 * A Planner / PM step with nothing to work on, on a project with a GitHub
 * Issues tracker and history, files tickets instead of planning code.
 */

/** The step input for a backlog-mode Planner / PM step. */
export function backlogModeInput(args: {
  runId: string;
  agentRef: string;
  maxIssues: number;
  queueIssues: boolean;
}): Record<string, unknown> {
  const queueNote = args.queueIssues
    ? ' The project queues the issues you file for later runs (in "Depends on" order), so make each one ready to implement as written.'
    : ' The issues you file wait for a maintainer to approve them.';
  return {
    runId: args.runId,
    agentRef: args.agentRef,
    mode: BACKLOG_MODE,
    maxIssues: args.maxIssues,
    instruction:
      'No task is queued for this project. Do not write code. Read the mission, docs and code, list the open issues with tracker.list_issues so nothing is duplicated, then file up to `maxIssues` well-scoped issues with tracker.create_issue: each with a goal, the files to change, steps, acceptance checks, and a "Depends on: #<n>" line when it builds on another issue (open or just filed). Never write backlog, TODO or roadmap markdown files. Final message: a short list of the issues you filed.' +
      queueNote,
  };
}

/**
 * The backlog-mode input when this step qualifies, else null. Called once
 * the step found no queued task to claim. Sets the run's title so the run
 * list says what it is doing.
 */
export async function loadBacklogModeInput(args: {
  organizationId: string;
  projectId: string;
  runId: string;
  agentRef: string;
  hasRunInstruction: boolean;
}): Promise<Record<string, unknown> | null> {
  const { organizationId, projectId, runId } = args;
  if (args.hasRunInstruction) return null;
  const [tracker, queuedTasks, runTasks, priorChangesets] = await Promise.all([
    withTenant(organizationId, (tx) =>
      tx.trackerTarget.findFirst({
        where: { projectId, disabledAt: null, adapterId: 'github-issues' },
        select: { config: true },
      }),
    ),
    withTenant(organizationId, (tx) =>
      tx.intentInboxItem.count({ where: { projectId, status: INTENT_STATUS_QUEUED } }),
    ),
    withTenant(organizationId, (tx) =>
      tx.intentInboxItem.count({ where: { pickedUpRunId: runId } }),
    ),
    withTenant(organizationId, (tx) => tx.changeset.count({ where: { projectId } })),
  ]);
  const settings = issueIntakeSettings(tracker?.config);
  const applies = backlogModeApplies({
    queuedTasks,
    runHasTask: runTasks > 0,
    hasRunInstruction: args.hasRunInstruction,
    hasIssueTracker: !!tracker,
    maxIssuesPerRun: settings.maxIssuesPerRun,
    priorChangesets,
  });
  if (!applies) return null;
  await withTenant(organizationId, (tx) =>
    tx.dailyRun.updateMany({
      where: { id: runId, taskIntentId: null },
      data: { taskTitle: BACKLOG_RUN_TITLE_PENDING, taskGoal: null },
    }),
  );
  return backlogModeInput({
    runId,
    agentRef: args.agentRef,
    maxIssues: settings.maxIssuesPerRun,
    queueIssues: settings.queueBacklogIssues,
  });
}

/** True when a step's input is a backlog-mode input. */
export function isBacklogModeInput(input: unknown): boolean {
  return (
    typeof input === 'object' &&
    input !== null &&
    (input as { mode?: unknown }).mode === BACKLOG_MODE
  );
}

/** Skills a backlog-mode step is granted, appended to the policy allowlist in place. */
export function grantBacklogModeSkills(allowedSkillNames: string[]): readonly string[] {
  for (const s of BACKLOG_MODE_SKILLS)
    if (!allowedSkillNames.includes(s)) allowedSkillNames.push(s);
  return BACKLOG_MODE_SKILLS;
}

/**
 * The output a finished backlog-mode step records: the issues its
 * `tracker.create_issue` calls filed. Also gives the run its final title.
 */
export async function finishBacklogModeStep(args: {
  organizationId: string;
  runId: string;
  stepId: string;
  markdown: string;
}): Promise<BacklogModeOutput> {
  const { organizationId, runId, stepId } = args;
  const calls = await withTenant(organizationId, (tx) =>
    tx.toolCall.findMany({
      where: { agentStepId: stepId, skillName: 'tracker.create_issue', isError: false },
      orderBy: { sequence: 'asc' },
      select: { output: true },
    }),
  );
  const issues = backlogIssuesFromToolCalls(calls.map((c) => c.output));
  await withTenant(organizationId, (tx) =>
    tx.dailyRun.updateMany({
      where: { id: runId, taskIntentId: null },
      data: { taskTitle: backlogRunTitle(issues.length), taskGoal: null },
    }),
  );
  return { mode: BACKLOG_MODE, issues, markdown: args.markdown };
}
