import { describe, expect, it } from 'vitest';
import { buildRunStory } from '../src/lib/run-story';
import { runOptionLabels } from '../src/lib/run-now';
import { failedRun } from './fixtures/run-story';

const now = Date.parse('2026-12-03T12:00:00Z');

/** The failed fixture's planner only, ended as the given status. */
function plannedRun(status: string, metadata: Record<string, unknown>) {
  const input = failedRun();
  input.run = { ...input.run, status, metadata };
  input.workflows = input.workflows.map((w) => ({
    ...w,
    status: 'done',
    agentSteps: w.agentSteps.filter((s) => s.agentKind === 'Planner'),
  }));
  return input;
}

describe('run story for runs started with options', () => {
  it('says a plan-only run stopped after planning and the task is queued again', () => {
    const story = buildRunStory(plannedRun('done', { manual: true, runOptions: { planOnly: true } }), now);
    expect(story.outcome).toBe('Plan only: finished with a plan, no code was changed. The task is back in the queue.');
  });

  it('explains a run stopped at its budget cap', () => {
    const input = plannedRun('failed', {
      runOptions: { usdCap: 1 },
      failureReason: 'run_budget_exhausted',
    });
    expect(buildRunStory(input, now).outcome).toBe('Stopped: budget cap reached: the run stopped at its spending cap.');
  });

  it('explains why a run of a batch never started', () => {
    const skipped = plannedRun('cancelled', { cancelReason: 'task_unavailable' });
    skipped.workflows = [];
    expect(buildRunStory(skipped, now).outcome).toMatch(/^Skipped: its task was cancelled or taken/);
    const claimed = plannedRun('cancelled', { cancelReason: 'issue_claimed' });
    claimed.workflows = [];
    expect(buildRunStory(claimed, now).outcome).toMatch(/^Stopped: someone else had already taken its GitHub issue/);
    const closed = plannedRun('cancelled', { cancelReason: 'issue_closed' });
    closed.workflows = [];
    expect(buildRunStory(closed, now).outcome).toMatch(/^Stopped: its GitHub issue was closed/);
    const stopped = plannedRun('cancelled', { cancelReason: 'batch_cancelled' });
    stopped.workflows = [];
    expect(buildRunStory(stopped, now).outcome).toBe(
      'Not started: an earlier run started with it was cancelled or stopped.',
    );
  });
});

describe('runOptionLabels', () => {
  it('labels what the run was started with', () => {
    expect(
      runOptionLabels({
        runOptions: { planOnly: true, usdCap: 2, instruction: 'Keep it small.' },
        batch: { id: 'b', index: 2, total: 3 },
      }).map((l) => l.label),
    ).toEqual(['plan only', 'cap $2.00', 'run 2 of 3', 'with an instruction']);
    expect(runOptionLabels({ manual: true })).toEqual([]);
    expect(runOptionLabels(undefined)).toEqual([]);
  });
});
