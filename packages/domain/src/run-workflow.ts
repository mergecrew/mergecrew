import { selectBudgetProfile } from './budget-profiles.js';
import {
  GRAPH_END,
  findGraphEntryNode,
  findNextGraphNode,
  getNodeAgents,
  type GraphDefinition,
} from './graph-profile.js';
import type { MergecrewConfig, WorkflowDef } from './lifecycle.js';
import { isPlanningKind } from './run-options.js';

/**
 * Which workflow a run starts with. By default the lifecycle's first
 * workflow; a budget profile can name another (`budgetProfiles.<name>.
 * workflow`), so a task tagged with that profile can, for example, skip
 * the separate Planner: the Coder plans and codes in one step.
 *
 * The orchestrator decides once, as the run starts, from the task the
 * run will take, and records a non-default choice on
 * `daily_runs.metadata.workflow` for the runner.
 */

export interface RunWorkflowChoice {
  workflowId: string;
  /** The budget profile that picked the workflow; null for the default. */
  profile: string | null;
}

/**
 * The workflow for a run on a task. `taskBody` is null when no task is
 * queued: the first workflow runs, so the Planner's discovery mode still
 * works. A plan-only run also keeps the first workflow (it needs its
 * planning agent). `budgetProfile` is the profile picked in Run now,
 * which wins over the task's tag. A profile without `workflow`, or one
 * naming a workflow the lifecycle no longer has: the first workflow.
 * Null when the lifecycle has no workflows.
 */
export function selectRunWorkflow(
  cfg: Pick<MergecrewConfig, 'lifecycle' | 'budgetProfiles'>,
  opts: { taskBody: string | null; budgetProfile?: string; planOnly?: boolean },
): RunWorkflowChoice | null {
  const workflows = cfg.lifecycle?.workflows ?? [];
  const first = workflows[0];
  if (!first) return null;
  const fallback = { workflowId: first.id, profile: null };
  if (opts.taskBody === null || opts.planOnly) return fallback;
  const profiles = cfg.budgetProfiles ?? {};
  const name =
    opts.budgetProfile && profiles[opts.budgetProfile]
      ? opts.budgetProfile
      : selectBudgetProfile(cfg, opts.taskBody)?.name;
  const wanted = name ? profiles[name]?.workflow : undefined;
  if (!name || !wanted || !workflows.some((wf) => wf.id === wanted)) return fallback;
  return { workflowId: wanted, profile: name };
}

/** True when any profile names a workflow (otherwise the choice is always the first). */
export function profilesPickWorkflows(cfg: Pick<MergecrewConfig, 'budgetProfiles'>): boolean {
  return Object.values(cfg.budgetProfiles ?? {}).some((p) => !!p.workflow);
}

/** Resolves an agent ref to its kind (lifecycle agents, then built-ins). */
export type AgentKindOf = (agentRef: string) => string | undefined;

/** True when the workflow has a Planner or PM, the agents that claim the task. */
export function workflowHasPlanner(wf: Pick<WorkflowDef, 'agents'>, kindOf: AgentKindOf): boolean {
  return wf.agents.some((ref) => isPlanningKind(kindOf(ref)));
}

/**
 * Where a graph-dispatched run (careful / custom profile) enters the
 * graph for a workflow a budget profile picked. A workflow without a
 * Planner / PM skips the graph's leading planning nodes, following each
 * one's default edge (planner → coder in the careful graph). Any other
 * workflow, or a graph whose planning node has no default successor:
 * the graph's own entry. Undefined when the graph has no unique entry.
 */
export function graphEntryForWorkflow(
  graph: GraphDefinition,
  wf: Pick<WorkflowDef, 'agents'>,
  kindOf: AgentKindOf,
): string | undefined {
  const entry = findGraphEntryNode(graph);
  if (!entry || workflowHasPlanner(wf, kindOf)) return entry;
  let key = entry;
  const seen = new Set<string>();
  while (!seen.has(key)) {
    seen.add(key);
    const agents = getNodeAgents(graph.graph.nodes[key]!);
    const skip =
      agents.length > 0 &&
      agents.every((ref) => isPlanningKind(kindOf(ref)) && !wf.agents.includes(ref));
    if (!skip) return key;
    const next = findNextGraphNode(graph, key);
    if (!next || next === GRAPH_END || !graph.graph.nodes[next]) return entry;
    key = next;
  }
  return entry;
}

/** A workflow choice recorded on the run (`daily_runs.metadata.workflow`). */
export interface RecordedRunWorkflow {
  id: string;
  profile: string | null;
  intentId: string | null;
}

/** The run's recorded workflow choice, or null when it runs the default. */
export function runWorkflowOf(metadata: unknown): RecordedRunWorkflow | null {
  const meta =
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : null;
  const raw = meta?.workflow;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { id, profile, intentId } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !id) return null;
  return {
    id,
    profile: typeof profile === 'string' ? profile : null,
    intentId: typeof intentId === 'string' ? intentId : null,
  };
}

/**
 * True when the run's recorded workflow has no Planner / PM: its Coder
 * takes the task itself and plans and codes in one step. False for runs
 * on the default workflow, so existing lifecycles keep their behaviour.
 */
export function runSkipsPlanning(
  cfg: Pick<MergecrewConfig, 'lifecycle'>,
  metadata: unknown,
  kindOf: AgentKindOf,
): boolean {
  const recorded = runWorkflowOf(metadata);
  if (!recorded) return false;
  const wf = cfg.lifecycle?.workflows?.find((w) => w.id === recorded.id);
  return !!wf && !workflowHasPlanner(wf, kindOf);
}
