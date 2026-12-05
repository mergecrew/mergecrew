/**
 * Workflow choice per task: a budget profile's `workflow` picks the
 * workflow a run starts with; a workflow without a Planner enters the
 * careful graph at the Coder.
 */
import { describe, expect, it } from 'vitest';
import { CAREFUL_GRAPH, ROSTER_GRAPH, type GraphDefinition } from '../src/graph-profile.js';
import type { MergecrewConfig } from '../src/lifecycle.js';
import {
  graphEntryForWorkflow,
  profilesPickWorkflows,
  runSkipsPlanning,
  runWorkflowOf,
  selectRunWorkflow,
  workflowHasPlanner,
} from '../src/run-workflow.js';

const KINDS: Record<string, string> = {
  planner: 'Planner',
  pm: 'PM',
  discovery: 'Discovery',
  coder: 'Coder',
  reviewer: 'Reviewer',
  backend_engineer: 'BackendEngineer',
};
const kindOf = (ref: string) => KINDS[ref];

const cfg = {
  lifecycle: {
    workflows: [
      { id: 'multi-agent', agents: ['planner', 'coder', 'reviewer'], out: [], transitions: [] },
      { id: 'quick', agents: ['coder', 'reviewer'], out: [], transitions: [] },
    ],
  },
  budgetProfiles: {
    default: { agents: {}, run: { usd: 10 } },
    quick: { agents: {}, description: 'Small tasks', workflow: 'quick' },
    research: { agents: {}, run: { usd: 4 } },
    stale: { agents: {}, workflow: 'removed-since' },
  },
} as unknown as MergecrewConfig;

describe('selectRunWorkflow', () => {
  it("starts the workflow the task's profile names", () => {
    expect(selectRunWorkflow(cfg, { taskBody: '[quick] Fix a typo in the footer' })).toEqual({
      workflowId: 'quick',
      profile: 'quick',
    });
  });

  it('starts the first workflow for profiles without a workflow, untagged tasks and unknown tags', () => {
    const first = { workflowId: 'multi-agent', profile: null };
    expect(selectRunWorkflow(cfg, { taskBody: '[research] Compare libraries' })).toEqual(first);
    expect(selectRunWorkflow(cfg, { taskBody: 'Add a CSV export' })).toEqual(first);
    expect(selectRunWorkflow(cfg, { taskBody: '[nope] Add a CSV export' })).toEqual(first);
  });

  it('starts the first workflow when nothing is queued, so discovery still runs', () => {
    expect(selectRunWorkflow(cfg, { taskBody: null })).toEqual({
      workflowId: 'multi-agent',
      profile: null,
    });
    expect(selectRunWorkflow(cfg, { taskBody: null, budgetProfile: 'quick' })?.workflowId).toBe(
      'multi-agent',
    );
  });

  it('lets the Run now profile win over the task tag', () => {
    expect(
      selectRunWorkflow(cfg, { taskBody: 'Untagged', budgetProfile: 'quick' })?.workflowId,
    ).toBe('quick');
    expect(
      selectRunWorkflow(cfg, { taskBody: '[quick] Tagged', budgetProfile: 'research' })?.workflowId,
    ).toBe('multi-agent');
    // A Run now profile the lifecycle no longer defines: the task's tag decides.
    expect(
      selectRunWorkflow(cfg, { taskBody: '[quick] Tagged', budgetProfile: 'gone' })?.workflowId,
    ).toBe('quick');
  });

  it('keeps the first workflow for plan-only runs and for a workflow the lifecycle no longer has', () => {
    expect(selectRunWorkflow(cfg, { taskBody: '[quick] Fix', planOnly: true })?.workflowId).toBe(
      'multi-agent',
    );
    expect(selectRunWorkflow(cfg, { taskBody: '[stale] Fix' })?.workflowId).toBe('multi-agent');
  });

  it('is null without workflows, and the default profile can pick one too', () => {
    expect(
      selectRunWorkflow({ lifecycle: { workflows: [] } } as never, { taskBody: 'x' }),
    ).toBeNull();
    const withDefault = {
      ...cfg,
      budgetProfiles: { default: { agents: {}, workflow: 'quick' } },
    } as unknown as MergecrewConfig;
    expect(selectRunWorkflow(withDefault, { taskBody: 'Untagged' })).toEqual({
      workflowId: 'quick',
      profile: 'default',
    });
  });

  it('profilesPickWorkflows is true only when a profile names a workflow', () => {
    expect(profilesPickWorkflows(cfg)).toBe(true);
    expect(profilesPickWorkflows({ budgetProfiles: { default: { agents: {} } } } as never)).toBe(
      false,
    );
    expect(profilesPickWorkflows({} as never)).toBe(false);
  });
});

describe('workflowHasPlanner', () => {
  it('looks for a Planner or PM agent', () => {
    expect(workflowHasPlanner({ agents: ['planner', 'coder'] }, kindOf)).toBe(true);
    expect(workflowHasPlanner({ agents: ['pm', 'backend_engineer'] }, kindOf)).toBe(true);
    expect(workflowHasPlanner({ agents: ['coder', 'reviewer'] }, kindOf)).toBe(false);
    expect(workflowHasPlanner({ agents: ['unknown'] }, kindOf)).toBe(false);
  });
});

describe('graphEntryForWorkflow', () => {
  it('enters the careful graph at the coder for a workflow without a planner', () => {
    expect(graphEntryForWorkflow(CAREFUL_GRAPH, { agents: ['coder', 'reviewer'] }, kindOf)).toBe(
      'coder',
    );
  });

  it("keeps the graph's entry for a workflow with a planner", () => {
    expect(
      graphEntryForWorkflow(CAREFUL_GRAPH, { agents: ['planner', 'coder', 'reviewer'] }, kindOf),
    ).toBe('planner');
  });

  it('does not skip non-planning entries (roster discovery)', () => {
    expect(graphEntryForWorkflow(ROSTER_GRAPH, { agents: ['backend_engineer'] }, kindOf)).toBe(
      'discovery',
    );
  });

  it("keeps the graph's entry when the planning node has no default successor", () => {
    const graph: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { planner: { agentRef: 'planner' }, coder: { agentRef: 'coder' } },
        edges: [
          { from: 'planner', to: 'coder', when: 'go' },
          { from: 'planner', to: '__end__', when: 'discovery' },
          { from: 'coder', to: '__end__' },
        ],
      },
    };
    expect(graphEntryForWorkflow(graph, { agents: ['coder'] }, kindOf)).toBe('planner');
  });

  it('skips consecutive planning nodes (custom graph pm → planner → coder)', () => {
    const graph: GraphDefinition = {
      version: 1,
      graph: {
        nodes: {
          pm: { agentRef: 'pm' },
          planner: { agentRef: 'planner' },
          coder: { agentRef: 'coder' },
        },
        edges: [
          { from: 'pm', to: 'planner' },
          { from: 'planner', to: 'coder' },
          { from: 'coder', to: '__end__' },
        ],
      },
    };
    expect(graphEntryForWorkflow(graph, { agents: ['coder'] }, kindOf)).toBe('coder');
  });
});

describe('runWorkflowOf / runSkipsPlanning', () => {
  const meta = (workflow: unknown) => ({ manual: true, workflow });

  it('reads the recorded choice and drops malformed ones', () => {
    expect(runWorkflowOf(meta({ id: 'quick', profile: 'quick', intentId: 'i1' }))).toEqual({
      id: 'quick',
      profile: 'quick',
      intentId: 'i1',
    });
    expect(runWorkflowOf(meta({ id: 'quick' }))).toEqual({
      id: 'quick',
      profile: null,
      intentId: null,
    });
    expect(runWorkflowOf(meta({ id: '' }))).toBeNull();
    expect(runWorkflowOf(meta('quick'))).toBeNull();
    expect(runWorkflowOf(null)).toBeNull();
  });

  it('is true only for a recorded workflow without a planner', () => {
    expect(runSkipsPlanning(cfg, meta({ id: 'quick', profile: 'quick' }), kindOf)).toBe(true);
    expect(runSkipsPlanning(cfg, meta({ id: 'multi-agent', profile: 'x' }), kindOf)).toBe(false);
    // Runs on the default workflow record nothing: existing behaviour.
    expect(runSkipsPlanning(cfg, { manual: true }, kindOf)).toBe(false);
    // A workflow removed from the lifecycle since the run started.
    expect(runSkipsPlanning(cfg, meta({ id: 'gone' }), kindOf)).toBe(false);
  });
});
