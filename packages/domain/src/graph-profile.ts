/**
 * Project graph-profile schema + validator (#336).
 *
 * The graph profile selects how a run dispatches agents:
 *
 *   - `fast`:    one agent per workflow node (V1 legacy behavior).
 *   - `careful`: planner -> coder -> reviewer with reviewer-driven
 *                loop-back to the coder. Default loop cap = 3 rounds.
 *   - `custom`:  parse `graphYaml` against `GraphDefinitionSchema`.
 *
 * The custom YAML body is operator-editable from project settings.
 * This module defines the schema, parses YAML, and runs structural
 * validations (no missing nodes, every node reachable from START,
 * every path terminates at __end__, agentRefs resolve against the
 * project's lifecycle YAML).
 */

import { z } from 'zod';
import { parse as parseYaml } from 'yaml';

export const GRAPH_END = '__end__';

export type GraphProfile = 'fast' | 'careful' | 'roster' | 'custom';
export const GraphProfile = z.enum(['fast', 'careful', 'roster', 'custom']);

/**
 * Conditional edge: routes from `from` to one of `options` based on
 * the `when` value emitted by the from-node. For the reviewer node,
 * `when` is one of 'approve' / 'requestChanges'.
 */
export const GraphEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  when: z.string().optional(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

/**
 * Fan-in failure semantics for a multi-agent node (D2 of #516):
 * - `strict` (default): the stage fails if any of its parallel agents
 *   fails. Implementation stages should use this — half a feature is
 *   worse than no feature.
 * - `lenient`: the stage succeeds if at least one agent succeeded.
 *   Post-deploy reporters (Observation, BugTriage, DocWriter,
 *   DesignReviewer) should use this — none of them gating each other
 *   is the whole point of running them in parallel.
 */
export const FanInPolicy = z.enum(['strict', 'lenient']);
export type FanInPolicy = z.infer<typeof FanInPolicy>;

export const GraphNodeSchema = z
  .object({
    /**
     * Key into the project's lifecycle `agents` map. Single-agent
     * convenience — the dispatcher normalizes `{ agentRef: 'foo' }`
     * to `{ agents: ['foo'] }` internally. Set exactly one of
     * `agentRef` / `agents`.
     */
    agentRef: z.string().min(1).optional(),
    /**
     * Parallel multi-agent node (D1 of #516, V2.af). Every listed
     * agent is dispatched concurrently when the graph enters this
     * node; `dispatchGraphNext` waits for all of them to terminate
     * before resolving the outgoing edge. Single-element arrays are
     * equivalent to `agentRef` — use whichever reads better.
     */
    agents: z.array(z.string().min(1)).min(1).optional(),
    /**
     * Fan-in failure semantics (D2). Defaults to `strict`. Ignored
     * for single-agent nodes (one step, one outcome).
     */
    policy: FanInPolicy.optional(),
  })
  .refine(
    (n) => Boolean(n.agentRef) !== Boolean(n.agents),
    'GraphNode requires exactly one of `agentRef` (single-agent) or `agents` (parallel multi-agent).',
  );
export type GraphNode = z.infer<typeof GraphNodeSchema>;

/**
 * Normalize a graph node into the explicit `agents: string[]` form,
 * so dispatchers don't have to branch on `agentRef` vs `agents` at
 * every call site.
 */
export function getNodeAgents(node: GraphNode): string[] {
  return node.agents ?? (node.agentRef ? [node.agentRef] : []);
}

export const GraphDefinitionSchema = z.object({
  version: z.literal(1),
  graph: z.object({
    nodes: z.record(z.string(), GraphNodeSchema),
    edges: z.array(GraphEdgeSchema),
  }),
});
export type GraphDefinition = z.infer<typeof GraphDefinitionSchema>;

/**
 * `roster` profile (#516, V2.af). The original mergecrew design
 * materialized as a graph: Discovery → PM → Implementation (BE+FE
 * parallel) → QA → DeployDev (SRE) → Observation (4 reporters in
 * parallel) → end. QA's verdict routes either to deploy_dev on pass
 * or back to PM on fail (PM-loopback per D3 of #516) — re-running PM
 * lets it revise the spec, and the engineers re-implement against the
 * new spec. The reviewer-style loop cap (`REVIEW_LOOP_CAP`, default 3)
 * applies to this cycle too; exhaustion routes to a human gate (handled
 * by the orchestrator).
 *
 * Multi-agent nodes (`implementation`, `observation`) carry an explicit
 * `policy` (D2): implementation is `strict` (any engineer failure
 * fails the stage — half a feature isn't a feature); observation is
 * `lenient` (post-deploy reporters shouldn't gate each other).
 *
 * The node keys deliberately match the YAML workflow ids in
 * `DEFAULT_MERGECREW_YAML` so the lifecycle viewer (#527) can render
 * them with the same labels operators see in YAML.
 */
export const ROSTER_GRAPH: GraphDefinition = {
  version: 1,
  graph: {
    nodes: {
      discovery: { agentRef: 'discovery' },
      pm: { agentRef: 'pm' },
      implementation: {
        agents: ['backend_engineer', 'frontend_engineer'],
        policy: 'strict',
      },
      qa: { agentRef: 'qa' },
      deploy_dev: { agentRef: 'sre' },
      observation: {
        agents: ['observation', 'design_reviewer', 'bug_triage', 'doc_writer'],
        policy: 'lenient',
      },
    },
    edges: [
      // Discovery short-circuits to end when the run had no queued
      // intent and the agent produced candidate directions instead of
      // a spec to act on. Mirrors the careful-graph behavior (#492).
      { from: 'discovery', to: GRAPH_END, when: 'discovery' },
      { from: 'discovery', to: 'pm' },
      { from: 'pm', to: 'implementation' },
      { from: 'implementation', to: 'qa' },
      // QA verdict routes the run forward or loops back to PM for
      // spec revision (D3). Loop cap is enforced by the orchestrator
      // using the existing `REVIEW_LOOP_CAP` constant.
      { from: 'qa', to: 'deploy_dev', when: 'tests_pass' },
      // tests_skipped (#566): no test setup was detected (e.g., a
      // freshly scaffolded repo). Treat as a passthrough rather than
      // looping QA → PM, which would burn LLM cycles trying to "fix"
      // a non-regression. Orchestrator policy may later require a
      // human gate for tests_skipped on sensitive changesets.
      { from: 'qa', to: 'deploy_dev', when: 'tests_skipped' },
      { from: 'qa', to: 'pm', when: 'tests_fail' },
      { from: 'deploy_dev', to: 'observation' },
      { from: 'observation', to: GRAPH_END },
    ],
  },
};

/**
 * `careful` profile, materialized as a graph definition. Used by the
 * runner (#338 wires it in) for any project on the careful profile —
 * no YAML body needed.
 */
export const CAREFUL_GRAPH: GraphDefinition = {
  version: 1,
  graph: {
    nodes: {
      planner: { agentRef: 'planner' },
      coder: { agentRef: 'coder' },
      reviewer: { agentRef: 'reviewer' },
    },
    edges: [
      // First-run discovery (#492). When the planner ran without any
      // seed task and emitted candidate directions instead of a plan,
      // the orchestrator routes to __end__ on this signal so the
      // coder + reviewer don't fan out against an empty plan.
      { from: 'planner', to: GRAPH_END, when: 'discovery' },
      { from: 'planner', to: 'coder' },
      { from: 'coder', to: 'reviewer' },
      { from: 'reviewer', to: 'coder', when: 'requestChanges' },
      { from: 'reviewer', to: GRAPH_END, when: 'approve' },
    ],
  },
};

export interface GraphValidationIssue {
  path: string;
  message: string;
}

/**
 * Validate a parsed graph definition for structural soundness:
 *
 *   1. Every edge's `from` and `to` must reference a defined node or
 *      `__end__`.
 *   2. Every node must be reachable from at least one edge's `from`
 *      (no orphans).
 *   3. There must be at least one path that terminates at `__end__`.
 *   4. (Optional) `availableAgentRefs` cross-check: every node's
 *      `agentRef` must exist in the project's lifecycle.
 *
 * Returns an empty array when the graph is valid. Callers should
 * present each issue at the location indicated by `path`.
 */
export function validateGraphDefinition(
  def: GraphDefinition,
  opts: { availableAgentRefs?: string[] } = {},
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = [];
  const nodeKeys = new Set(Object.keys(def.graph.nodes));

  // 1. Edges reference defined nodes (or __end__ as the target).
  for (let i = 0; i < def.graph.edges.length; i++) {
    const e = def.graph.edges[i]!;
    if (!nodeKeys.has(e.from)) {
      issues.push({
        path: `graph.edges[${i}].from`,
        message: `unknown node "${e.from}"`,
      });
    }
    if (e.to !== GRAPH_END && !nodeKeys.has(e.to)) {
      issues.push({
        path: `graph.edges[${i}].to`,
        message: `unknown node "${e.to}" (use "${GRAPH_END}" to terminate)`,
      });
    }
  }

  // 2. Every node appears as the `from` of at least one edge OR is the
  //    entry point. We pick the entry as the unique node with no edges
  //    pointing INTO it. If no such node exists, that's its own error.
  const referencedAsTo = new Set<string>();
  for (const e of def.graph.edges) {
    if (e.to !== GRAPH_END) referencedAsTo.add(e.to);
  }
  const possibleEntries = [...nodeKeys].filter((k) => !referencedAsTo.has(k));
  if (possibleEntries.length === 0) {
    issues.push({
      path: 'graph.nodes',
      message: 'no entry node: every node is the target of some edge (cycle without a start)',
    });
  } else if (possibleEntries.length > 1) {
    issues.push({
      path: 'graph.nodes',
      message: `multiple candidate entry nodes (${possibleEntries.join(', ')}). Only one node should have no inbound edge.`,
    });
  }

  // 3. At least one edge must terminate at __end__.
  const hasTerminator = def.graph.edges.some((e) => e.to === GRAPH_END);
  if (!hasTerminator) {
    issues.push({
      path: 'graph.edges',
      message: `no edge terminates at "${GRAPH_END}" — the graph would never finish`,
    });
  }

  // 4. agentRefs resolve against the project's lifecycle. Every agent
  //    in `getNodeAgents()` (single-agent `agentRef` or multi-agent
  //    `agents`) is checked against the project's available refs.
  if (opts.availableAgentRefs) {
    const available = new Set(opts.availableAgentRefs);
    for (const [nodeKey, node] of Object.entries(def.graph.nodes)) {
      for (const ref of getNodeAgents(node)) {
        if (!available.has(ref)) {
          issues.push({
            path: `graph.nodes.${nodeKey}`,
            message: `agentRef "${ref}" does not exist in this project's lifecycle agents`,
          });
        }
      }
    }
  }

  return issues;
}

/**
 * Pick the entry node of a graph — the unique node that no edge
 * targets. Returns undefined when zero or multiple candidates exist
 * (the validator catches this on save; callers can treat undefined as
 * a hard error at dispatch time).
 */
export function findGraphEntryNode(def: GraphDefinition): string | undefined {
  const referencedAsTo = new Set<string>();
  for (const e of def.graph.edges) {
    if (e.to !== GRAPH_END) referencedAsTo.add(e.to);
  }
  const candidates = Object.keys(def.graph.nodes).filter((k) => !referencedAsTo.has(k));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * Find the next node to dispatch given the current node + an optional
 * routing `signal` (used by conditional edges — for the reviewer node,
 * 'approve' or 'requestChanges').
 *
 * Resolution:
 *   - If only one edge leaves `from`, take it.
 *   - If multiple edges share `from`, pick the one whose `when`
 *     matches `signal`. Falls back to the `when: 'approve'` edge for
 *     #348 minimal behavior (no verdict-driven routing yet); #349
 *     wires verdict parsing into the orchestrator and removes that
 *     fallback.
 *
 * Returns the literal `__end__` sentinel when the picked edge
 * terminates. Returns null when no edge resolves — the orchestrator
 * treats that as "advance the workflow as if no graph was wired".
 */
export function findNextGraphNode(
  def: GraphDefinition,
  fromNodeKey: string,
  signal?: string,
): string | null {
  const candidates = def.graph.edges.filter((e) => e.from === fromNodeKey);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.to;
  if (signal) {
    const match = candidates.find((e) => e.when === signal);
    if (match) return match.to;
  }
  // No signal (or signal matched nothing) → pick the default edge —
  // the one with no `when` condition. Lets a node have an unconditional
  // happy-path edge plus one or more labeled diversions (e.g. the
  // planner's `discovery` diversion in #492 + default → coder).
  const defaultEdge = candidates.find((e) => e.when === undefined);
  if (defaultEdge) return defaultEdge.to;
  // #348 legacy default for the reviewer (and any custom graph that
  // labels every edge): assume `approve`. Kept for back-compat — the
  // reviewer's verdict-parsing (#349) supplies the real signal in
  // production, so this only fires when callers pass no signal at all.
  const approve = candidates.find((e) => e.when === 'approve');
  if (approve) return approve.to;
  return null;
}

/**
 * Parse a custom-profile YAML body and validate it. Returns the parsed
 * definition on success, throws an Error with concatenated issue
 * messages on failure. Wraps zod parse errors + structural issues
 * behind a single throw site so callers don't need to handle both.
 */
export function parseAndValidateGraphYaml(
  yamlText: string,
  opts: { availableAgentRefs?: string[] } = {},
): GraphDefinition {
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch (e) {
    throw new Error(`graph yaml: parse error: ${(e as Error).message}`);
  }
  const zodResult = GraphDefinitionSchema.safeParse(parsed);
  if (!zodResult.success) {
    const msg = zodResult.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`graph yaml: shape error: ${msg}`);
  }
  const issues = validateGraphDefinition(zodResult.data, opts);
  if (issues.length > 0) {
    const msg = issues.map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new Error(`graph yaml: structural error: ${msg}`);
  }
  return zodResult.data;
}
