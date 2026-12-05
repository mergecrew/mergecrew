/**
 * No-plan Coder (a budget profile's workflow without a Planner): the
 * task stands in for the plan, and the Coder's prompt drops the plan
 * rules.
 */
import { describe, expect, it } from 'vitest';
import { CODER_SYSTEM_PROMPT } from '@mergecrew/agent-runtime';
import {
  CODER_NO_PLAN_NOTE,
  NO_PLAN_MODE,
  noPlanCoderInput,
  withNoPlanNote,
} from '../src/no-plan.js';

const task = {
  id: 'task-1',
  body: '[quick] Fix the footer link\n\nIt points at the old docs page.',
  submittedByUserId: null,
  sourceKey: null,
  contextPaths: [] as string[],
};

describe('noPlanCoderInput', () => {
  it('hands the Coder the task where the plan would be', () => {
    const input = noPlanCoderInput({ runId: 'r1', agentRef: 'coder', task });
    expect(input).toEqual({
      runId: 'r1',
      agentRef: 'coder',
      mode: NO_PLAN_MODE,
      instruction:
        'You are the coder coder. There is no separate plan: read the task (`task`), decide the minimal change, then make it.',
      task: { id: 'task-1', body: task.body },
    });
    expect(input).not.toHaveProperty('planMarkdown');
  });

  it("adds the task's context paths and the reviewer's feedback on a loop-back round", () => {
    const input = noPlanCoderInput({
      runId: 'r1',
      agentRef: 'coder',
      task: { ...task, contextPaths: ['docs/specs/'] },
      carefulReviewerFeedback: { reasoning: 'Missing test', requestedChanges: ['Add a test'] },
    });
    expect(input.instruction).toMatch(/read the repository context/);
    expect(input.contextPaths).toEqual(['docs/specs/']);
    expect(input.carefulReviewerFeedback).toEqual({
      reasoning: 'Missing test',
      requestedChanges: ['Add a test'],
    });
  });

  it('tells the Coder there is nothing to do without a task', () => {
    const input = noPlanCoderInput({ runId: 'r1', agentRef: 'coder', task: null });
    expect(input.mode).toBe(NO_PLAN_MODE);
    expect(input.instruction).toMatch(/No task is queued/);
    expect(input).not.toHaveProperty('task');
  });
});

describe('withNoPlanNote', () => {
  it('appends the no-plan note to the Coder prompt', () => {
    const prompt = withNoPlanNote(CODER_SYSTEM_PROMPT);
    expect(prompt.startsWith(CODER_SYSTEM_PROMPT)).toBe(true);
    expect(prompt.endsWith(CODER_NO_PLAN_NOTE)).toBe(true);
    expect(CODER_NO_PLAN_NOTE).toMatch(/decide the minimal change, then make it/);
    expect(CODER_NO_PLAN_NOTE).toMatch(/PLAN_GAP/);
  });
});
