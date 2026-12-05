/**
 * Validator tests for the project graph profile (#336). The validator
 * is what stops a malformed custom YAML from landing on a project
 * setting and silently bricking the runner, so the surface area
 * covered here is the operator-facing contract.
 */
import { describe, expect, it } from 'vitest';
import {
  CAREFUL_GRAPH,
  ROSTER_GRAPH,
  GRAPH_END,
  findGraphEntryNode,
  findNextGraphNode,
  getNodeAgents,
  parseAndValidateGraphYaml,
  validateGraphDefinition,
  GraphDefinitionSchema,
  type GraphDefinition,
} from '../src/graph-profile.js';

const careful = (): GraphDefinition => JSON.parse(JSON.stringify(CAREFUL_GRAPH));

describe('CAREFUL_GRAPH (the built-in careful profile)', () => {
  it('is structurally valid on its own terms', () => {
    expect(validateGraphDefinition(CAREFUL_GRAPH)).toEqual([]);
  });

  it('is valid when checked against a lifecycle that defines the three agents', () => {
    expect(
      validateGraphDefinition(CAREFUL_GRAPH, {
        availableAgentRefs: ['planner', 'coder', 'reviewer'],
      }),
    ).toEqual([]);
  });

  it('rejects when an agentRef is missing from the project lifecycle', () => {
    const issues = validateGraphDefinition(CAREFUL_GRAPH, {
      availableAgentRefs: ['planner', 'coder'], // no reviewer
    });
    expect(issues).toHaveLength(1);
    // Path points at the node, not at the field, because the same
    // validator now covers multi-agent `agents: []` nodes where an
    // individual agentRef would have no stable field path (#516).
    expect(issues[0]!.path).toBe('graph.nodes.reviewer');
  });
});

describe('validateGraphDefinition — structural issues', () => {
  it('flags an edge with an unknown `from` node', () => {
    const g = careful();
    g.graph.edges.push({ from: 'mystery', to: GRAPH_END });
    const issues = validateGraphDefinition(g);
    expect(issues.some((i) => /mystery/.test(i.message))).toBe(true);
  });

  it('flags an edge with an unknown `to` node', () => {
    const g = careful();
    g.graph.edges[0]!.to = 'nowhere';
    const issues = validateGraphDefinition(g);
    expect(issues.some((i) => /nowhere/.test(i.message))).toBe(true);
  });

  it('flags a graph with no terminator', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'planner' } },
        edges: [], // no edges → no terminator
      },
    };
    const issues = validateGraphDefinition(g);
    expect(issues.some((i) => /never finish/.test(i.message))).toBe(true);
  });

  it('flags a graph with multiple candidate entry nodes', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'planner' }, b: { agentRef: 'coder' } },
        edges: [
          { from: 'a', to: GRAPH_END },
          { from: 'b', to: GRAPH_END },
        ],
      },
    };
    const issues = validateGraphDefinition(g);
    expect(issues.some((i) => /multiple candidate entry/.test(i.message))).toBe(true);
  });

  it('flags a graph with no entry node (pure cycle)', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'planner' }, b: { agentRef: 'coder' } },
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
          { from: 'a', to: GRAPH_END }, // adds a terminator so we isolate the "no entry" error
        ],
      },
    };
    const issues = validateGraphDefinition(g);
    expect(issues.some((i) => /no entry node/.test(i.message))).toBe(true);
  });
});

describe('parseAndValidateGraphYaml', () => {
  it('parses + validates the careful graph yaml shape', () => {
    const yaml = `
version: 1
graph:
  nodes:
    planner: { agentRef: planner }
    coder: { agentRef: coder }
    reviewer: { agentRef: reviewer }
  edges:
    - from: planner
      to: coder
    - from: coder
      to: reviewer
    - from: reviewer
      to: coder
      when: requestChanges
    - from: reviewer
      to: __end__
      when: approve
`;
    const def = parseAndValidateGraphYaml(yaml, {
      availableAgentRefs: ['planner', 'coder', 'reviewer'],
    });
    expect(def.graph.nodes.planner!.agentRef).toBe('planner');
  });

  it('throws a parse error on malformed YAML', () => {
    expect(() => parseAndValidateGraphYaml('{ unclosed: [oops')).toThrow(/parse error/);
  });

  it('throws a shape error when the schema does not match', () => {
    const yaml = `
version: 1
graph:
  nodes: 'not-an-object'
  edges: []
`;
    expect(() => parseAndValidateGraphYaml(yaml)).toThrow(/shape error/);
  });

  it('throws a structural error when the graph is wrong', () => {
    const yaml = `
version: 1
graph:
  nodes:
    a: { agentRef: planner }
  edges: []
`;
    expect(() => parseAndValidateGraphYaml(yaml)).toThrow(/structural error/);
  });

  it('rejects an agentRef missing from the lifecycle when availableAgentRefs is set', () => {
    const yaml = `
version: 1
graph:
  nodes:
    a: { agentRef: nonexistent }
  edges:
    - from: a
      to: __end__
`;
    expect(() => parseAndValidateGraphYaml(yaml, { availableAgentRefs: ['planner'] })).toThrow(
      /agentRef.*nonexistent/,
    );
  });
});

describe('findGraphEntryNode (#348)', () => {
  it('returns the planner node for CAREFUL_GRAPH', () => {
    expect(findGraphEntryNode(CAREFUL_GRAPH)).toBe('planner');
  });

  it('returns undefined when no candidate exists (every node has an inbound edge)', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'x' }, b: { agentRef: 'y' } },
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
          { from: 'a', to: GRAPH_END },
        ],
      },
    };
    expect(findGraphEntryNode(g)).toBeUndefined();
  });

  it('returns undefined when multiple candidates exist', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'x' }, b: { agentRef: 'y' } },
        edges: [
          { from: 'a', to: GRAPH_END },
          { from: 'b', to: GRAPH_END },
        ],
      },
    };
    expect(findGraphEntryNode(g)).toBeUndefined();
  });
});

describe('findNextGraphNode (#348)', () => {
  it('returns the single successor when there is exactly one outgoing edge', () => {
    expect(findNextGraphNode(CAREFUL_GRAPH, 'coder')).toBe('reviewer');
  });

  it('picks the default (unlabeled) edge when no signal is supplied', () => {
    // Planner now has a labeled `discovery` edge + a default → coder
    // edge (#492). Default behavior without a signal goes to coder.
    expect(findNextGraphNode(CAREFUL_GRAPH, 'planner')).toBe('coder');
  });

  it('routes by `when` signal when multiple edges share a `from`', () => {
    expect(findNextGraphNode(CAREFUL_GRAPH, 'reviewer', 'approve')).toBe(GRAPH_END);
    expect(findNextGraphNode(CAREFUL_GRAPH, 'reviewer', 'requestChanges')).toBe('coder');
    // Planner's discovery diversion (#492) terminates the chain.
    expect(findNextGraphNode(CAREFUL_GRAPH, 'planner', 'discovery')).toBe(GRAPH_END);
  });

  it('falls back to the approve edge when no signal is supplied AND no default edge exists', () => {
    // Reviewer has no default edge — both outbound edges are labeled.
    // Pre-#492 the function fell through to `approve`; that fallback is
    // kept for back-compat with any custom graph that labels every edge.
    expect(findNextGraphNode(CAREFUL_GRAPH, 'reviewer')).toBe(GRAPH_END);
  });

  it('returns null when no edge leaves the given node', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'x' } },
        edges: [{ from: 'a', to: GRAPH_END }],
      },
    };
    expect(findNextGraphNode(g, 'no-such-node')).toBeNull();
  });

  it('returns null when multiple `when` edges exist but no signal matches and none is `approve`', () => {
    const g: GraphDefinition = {
      version: 1,
      graph: {
        nodes: { a: { agentRef: 'x' }, b: { agentRef: 'y' } },
        edges: [
          { from: 'a', to: 'b', when: 'foo' },
          { from: 'a', to: GRAPH_END, when: 'bar' },
        ],
      },
    };
    expect(findNextGraphNode(g, 'a', 'baz')).toBeNull();
  });

  it('walks a custom four-node graph end-to-end via entry + nextNode (#350)', () => {
    // Mirrors the "four-agent with a test-writer" example from the
    // multi-agent docs (docs/concepts.md#agents-and-roles).
    const yaml = `
version: 1
graph:
  nodes:
    plan:   { agentRef: planner }
    tests:  { agentRef: test_writer }
    code:   { agentRef: coder }
    review: { agentRef: reviewer }
  edges:
    - from: plan
      to: tests
    - from: tests
      to: code
    - from: code
      to: review
    - from: review
      to: code
      when: requestChanges
    - from: review
      to: __end__
      when: approve
`;
    const g = parseAndValidateGraphYaml(yaml, {
      availableAgentRefs: ['planner', 'test_writer', 'coder', 'reviewer'],
    });

    const entry = findGraphEntryNode(g);
    expect(entry).toBe('plan');

    expect(findNextGraphNode(g, 'plan')).toBe('tests');
    expect(findNextGraphNode(g, 'tests')).toBe('code');
    expect(findNextGraphNode(g, 'code')).toBe('review');
    // Reviewer routes based on its verdict signal.
    expect(findNextGraphNode(g, 'review', 'requestChanges')).toBe('code');
    expect(findNextGraphNode(g, 'review', 'approve')).toBe(GRAPH_END);
  });
});

describe('ROSTER_GRAPH (#516 — multi-stage / multi-agent profile)', () => {
  it('is structurally valid on its own terms', () => {
    expect(validateGraphDefinition(ROSTER_GRAPH)).toEqual([]);
  });

  it('is valid when checked against a lifecycle that defines the roster agents', () => {
    expect(
      validateGraphDefinition(ROSTER_GRAPH, {
        availableAgentRefs: [
          'discovery',
          'pm',
          'backend_engineer',
          'frontend_engineer',
          'qa',
          'sre',
          'observation',
          'design_reviewer',
          'bug_triage',
          'doc_writer',
        ],
      }),
    ).toEqual([]);
  });

  it('flags every missing agent across both single- and multi-agent nodes', () => {
    // Lifecycle missing one parallel agent (`frontend_engineer`) and
    // the QA node entirely. Both should be reported — the multi-agent
    // node reports one issue per missing member.
    const issues = validateGraphDefinition(ROSTER_GRAPH, {
      availableAgentRefs: [
        'discovery',
        'pm',
        'backend_engineer',
        'sre',
        'observation',
        'design_reviewer',
        'bug_triage',
        'doc_writer',
      ],
    });
    expect(issues.length).toBe(2);
    expect(issues.some((i) => /frontend_engineer/.test(i.message))).toBe(true);
    expect(issues.some((i) => /qa/.test(i.message))).toBe(true);
  });

  it('starts at discovery and ends at observation → __end__', () => {
    expect(findGraphEntryNode(ROSTER_GRAPH)).toBe('discovery');
    expect(findNextGraphNode(ROSTER_GRAPH, 'observation')).toBe(GRAPH_END);
  });

  it('routes discovery → pm by default and → __end__ on the discovery signal (first-run behavior)', () => {
    expect(findNextGraphNode(ROSTER_GRAPH, 'discovery')).toBe('pm');
    expect(findNextGraphNode(ROSTER_GRAPH, 'discovery', 'discovery')).toBe(GRAPH_END);
  });

  it('routes qa via its verdict signal (tests_pass → deploy_dev, tests_fail → pm loopback)', () => {
    expect(findNextGraphNode(ROSTER_GRAPH, 'qa', 'tests_pass')).toBe('deploy_dev');
    expect(findNextGraphNode(ROSTER_GRAPH, 'qa', 'tests_fail')).toBe('pm');
  });

  it('declares the parallel-stage policies per D2 of #516', () => {
    // Strict: a failed engineer fails the stage (implementation).
    // Lenient: a failed reporter doesn't gate the others (observation).
    expect(ROSTER_GRAPH.graph.nodes.implementation?.policy).toBe('strict');
    expect(ROSTER_GRAPH.graph.nodes.observation?.policy).toBe('lenient');
  });

  it('exposes the multi-agent rosters via getNodeAgents', () => {
    // Single-agent nodes normalize cleanly.
    expect(getNodeAgents(ROSTER_GRAPH.graph.nodes.discovery!)).toEqual(['discovery']);
    expect(getNodeAgents(ROSTER_GRAPH.graph.nodes.pm!)).toEqual(['pm']);
    expect(getNodeAgents(ROSTER_GRAPH.graph.nodes.qa!)).toEqual(['qa']);
    expect(getNodeAgents(ROSTER_GRAPH.graph.nodes.deploy_dev!)).toEqual(['sre']);
    // Multi-agent nodes return their declared parallel set.
    expect(getNodeAgents(ROSTER_GRAPH.graph.nodes.implementation!)).toEqual([
      'backend_engineer',
      'frontend_engineer',
    ]);
    expect(getNodeAgents(ROSTER_GRAPH.graph.nodes.observation!)).toEqual([
      'observation',
      'design_reviewer',
      'bug_triage',
      'doc_writer',
    ]);
  });
});

describe('GraphNodeSchema XOR refinement (#516)', () => {
  it('accepts a single-agent node (agentRef only)', () => {
    const parsed = GraphDefinitionSchema.safeParse({
      version: 1,
      graph: {
        nodes: { only: { agentRef: 'planner' } },
        edges: [{ from: 'only', to: GRAPH_END }],
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts a multi-agent node (agents array only)', () => {
    const parsed = GraphDefinitionSchema.safeParse({
      version: 1,
      graph: {
        nodes: { only: { agents: ['planner', 'reviewer'] } },
        edges: [{ from: 'only', to: GRAPH_END }],
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects a node that declares both agentRef and agents (ambiguous)', () => {
    const parsed = GraphDefinitionSchema.safeParse({
      version: 1,
      graph: {
        nodes: { both: { agentRef: 'planner', agents: ['planner'] } },
        edges: [{ from: 'both', to: GRAPH_END }],
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects a node that declares neither agentRef nor agents (empty)', () => {
    const parsed = GraphDefinitionSchema.safeParse({
      version: 1,
      graph: {
        nodes: { empty: {} },
        edges: [{ from: 'empty', to: GRAPH_END }],
      },
    });
    expect(parsed.success).toBe(false);
  });
});
