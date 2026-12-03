/**
 * The agent graph a Live lane draws (#957), derived from the project's
 * lifecycle: each workflow's agents in order (Planner → Coder → Reviewer,
 * plus any specialist or conditional agents the lifecycle lists), a
 * forward "hands off to" edge between neighbours, and a "sends back"
 * edge from every reviewer to the coder before it.
 */

export interface AgentNode {
  ref: string;
  kind: string;
  /** Short name on the node: the kind for stock refs, else the ref ("Source checker"). */
  label: string;
  /** The kind, when the label is a ref (specialists); null otherwise. */
  sub: string | null;
  /** Has a `runWhen` condition, so it may be skipped. */
  conditional: boolean;
}

export interface AgentEdge {
  from: string;
  to: string;
  kind: 'handoff' | 'sendback';
}

export interface AgentGraph {
  workflowId: string;
  nodes: AgentNode[];
  edges: AgentEdge[];
}

export interface LiveGraphs {
  byWorkflow: Record<string, AgentGraph>;
  /** The workflow a lane shows before its run says which one it is in. */
  defaultWorkflowId: string | null;
}

/** Loose view of `lifecycles.parsed`: only what the graph needs. */
export interface ParsedLifecycleLike {
  lifecycle?: { workflows?: Array<{ id: string; agents?: string[] }> } | null;
  agents?: Record<string, { kind?: string; runWhen?: unknown } | undefined> | null;
}

const STOCK_KINDS: Record<string, string> = {
  planner: 'Planner',
  coder: 'Coder',
  reviewer: 'Reviewer',
};

const norm = (v: string) => v.replace(/[^a-z0-9]/gi, '').toLowerCase();

export function humanizeRef(ref: string): string {
  const words = ref.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : ref;
}

export function agentNode(
  ref: string,
  def?: { kind?: string; runWhen?: unknown } | null,
  kindHint?: string | null,
): AgentNode {
  const kind = def?.kind ?? STOCK_KINDS[ref] ?? kindHint ?? humanizeRef(ref);
  const isStock = norm(ref) === norm(kind);
  return {
    ref,
    kind,
    label: isStock ? kind : humanizeRef(ref),
    sub: isStock ? null : kind,
    conditional: Boolean(def?.runWhen),
  };
}

function edgesFor(nodes: AgentNode[]): AgentEdge[] {
  const edges: AgentEdge[] = [];
  for (let i = 0; i + 1 < nodes.length; i++) {
    edges.push({ from: nodes[i]!.ref, to: nodes[i + 1]!.ref, kind: 'handoff' });
  }
  let lastCoder: string | null = null;
  for (const n of nodes) {
    if (n.kind === 'Coder') lastCoder = n.ref;
    else if (n.kind === 'Reviewer' && lastCoder) {
      edges.push({ from: n.ref, to: lastCoder, kind: 'sendback' });
    }
  }
  return edges;
}

export function buildAgentGraphs(parsed: ParsedLifecycleLike | null | undefined): LiveGraphs {
  const workflows = parsed?.lifecycle?.workflows ?? [];
  const agents = parsed?.agents ?? {};
  const byWorkflow: Record<string, AgentGraph> = {};
  for (const wf of workflows) {
    const refs = (wf.agents ?? []).filter((r, i, all) => all.indexOf(r) === i);
    const nodes = refs.map((ref) => agentNode(ref, agents[ref]));
    byWorkflow[wf.id] = { workflowId: wf.id, nodes, edges: edgesFor(nodes) };
  }
  // Prefer the workflow with the most agents: that's the multi-agent
  // one a run spends its time in.
  const defaultWorkflowId =
    Object.values(byWorkflow).sort((a, b) => b.nodes.length - a.nodes.length)[0]?.workflowId ?? null;
  return { byWorkflow, defaultWorkflowId };
}

/** The stock Planner → Coder → Reviewer graph, for projects with no lifecycle yet. */
export const FALLBACK_GRAPH: AgentGraph = (() => {
  const nodes = ['planner', 'coder', 'reviewer'].map((r) => agentNode(r));
  return { workflowId: 'default', nodes, edges: edgesFor(nodes) };
})();

/**
 * The graph a lane draws: its workflow's graph, plus any agent the run
 * actually used that the current lifecycle no longer lists (it changed
 * mid-run), appended at the end so nothing the run did is hidden.
 */
export function graphForLane(
  graphs: LiveGraphs,
  workflowId: string | null,
  seen: Array<{ ref: string; kind: string | null }>,
): AgentGraph {
  const base =
    (workflowId && graphs.byWorkflow[workflowId]) ||
    (graphs.defaultWorkflowId && graphs.byWorkflow[graphs.defaultWorkflowId]) ||
    FALLBACK_GRAPH;
  const known = new Set(base.nodes.map((n) => n.ref));
  const extra = seen.filter((s, i) => !known.has(s.ref) && seen.findIndex((x) => x.ref === s.ref) === i);
  if (extra.length === 0) return base;
  const nodes = [...base.nodes, ...extra.map((s) => agentNode(s.ref, null, s.kind))];
  return { workflowId: base.workflowId, nodes, edges: edgesFor(nodes) };
}
