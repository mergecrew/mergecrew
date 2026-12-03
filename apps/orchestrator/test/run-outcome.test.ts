import { describe, expect, it } from 'vitest';
import { runOutcome, workflowOutcome, type StepOutcomeLike } from '../src/run-outcome.js';

const step = (status: string, opts: Partial<StepOutcomeLike> = {}): StepOutcomeLike => ({
  status,
  failureReason: null,
  graphNodeKey: null,
  ...opts,
});

describe('workflowOutcome', () => {
  it('is done when every step finished', () => {
    expect(workflowOutcome([step('done'), step('done')])).toEqual({ status: 'done', failedStep: null });
  });

  it('is done for a workflow with no steps', () => {
    expect(workflowOutcome([]).status).toBe('done');
  });

  it('fails when any step failed, and names the first one', () => {
    const failed = step('failed', { id: 's2', failureReason: 'runner_dead' });
    const out = workflowOutcome([step('done', { id: 's1' }), failed, step('failed', { id: 's3' })]);
    expect(out.status).toBe('failed');
    expect(out.failedStep).toBe(failed);
  });

  it('treats budget and gate stops as failures of a required step', () => {
    expect(workflowOutcome([step('failed', { failureReason: 'tool_call_budget_exhausted' })]).status).toBe('failed');
    expect(workflowOutcome([step('failed', { failureReason: 'gate_reject' })]).status).toBe('failed');
  });

  it('is cancelled when a step was cancelled and none failed', () => {
    expect(workflowOutcome([step('done'), step('cancelled')]).status).toBe('cancelled');
  });

  it('prefers failed over cancelled', () => {
    expect(workflowOutcome([step('cancelled'), step('failed')]).status).toBe('failed');
  });

  it('fails a strict multi-agent stage when one of its agents failed', () => {
    const steps = [
      step('done', { graphNodeKey: 'implementation' }),
      step('failed', { graphNodeKey: 'implementation' }),
    ];
    expect(workflowOutcome(steps, new Set()).status).toBe('failed');
  });

  it('tolerates a failed agent on a lenient stage when another agent there finished', () => {
    const steps = [
      step('done', { graphNodeKey: 'pm' }),
      step('done', { graphNodeKey: 'observation' }),
      step('failed', { graphNodeKey: 'observation' }),
    ];
    expect(workflowOutcome(steps, new Set(['observation'])).status).toBe('done');
  });

  it('fails a lenient stage when none of its agents finished', () => {
    const steps = [
      step('failed', { graphNodeKey: 'observation' }),
      step('failed', { graphNodeKey: 'observation' }),
    ];
    expect(workflowOutcome(steps, new Set(['observation'])).status).toBe('failed');
  });

  it('only lets the lenient node off, not other nodes', () => {
    const steps = [
      step('done', { graphNodeKey: 'observation' }),
      step('failed', { graphNodeKey: 'coder' }),
    ];
    expect(workflowOutcome(steps, new Set(['observation'])).status).toBe('failed');
  });
});

describe('runOutcome', () => {
  it('is done when every workflow is done', () => {
    expect(runOutcome('running', ['done', 'done'])).toBe('done');
  });

  it('is failed when any workflow failed', () => {
    expect(runOutcome('running', ['done', 'failed'])).toBe('failed');
  });

  it('is cancelled when a workflow was cancelled and none failed', () => {
    expect(runOutcome('running', ['done', 'cancelled'])).toBe('cancelled');
  });

  it('keeps a status another path already ended the run with', () => {
    expect(runOutcome('cancelled', ['done'])).toBe('cancelled');
    expect(runOutcome('failed', ['done'])).toBe('failed');
  });
});
