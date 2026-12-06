'use client';

import { memo, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { clsx } from 'clsx';
import type { AgentGraph as Graph, AgentNode } from '@/lib/live/graph';
import type { Handoff } from '@/lib/live/reduce';
import styles from './live.module.css';

/**
 * One lane's agent graph (#957): the lifecycle's agents left to right,
 * "hands off to" arrows between them and "sends back" arcs underneath.
 * The agent at work glows; each handoff sends a short pulse along its
 * edge (once, only for handoffs that happen while the page is open).
 */

export type NodeState = 'waiting' | 'active' | 'done' | 'skipped' | 'failed';

/** Per-node timing, worked out by the lane from its steps and clock. */
export interface NodeTiming {
  /** Short line for the node; fitted to `lineMax(vertical)` characters. */
  line: string | null;
  /** Each attempt's time and cost, for the tooltip. */
  detail: string | null;
}

/** Characters the node's second line has room for. */
export const lineMax = (vertical: boolean) => (vertical ? 30 : 22);

const H = 46;
const PAD_TOP = 16;

/**
 * Two layouts: left to right on wide screens, top to bottom on phones
 * (so labels stay readable instead of shrinking or scrolling).
 */
export interface Layout {
  w: number;
  node(i: number): { x: number; y: number };
  edge(a: number, b: number): string;
  size(n: number, hasBack: boolean): { width: number; height: number };
}

export const HORIZONTAL: Layout = (() => {
  const W = 120;
  const STEP = 160;
  const PAD_X = 6;
  const CY = PAD_TOP + H / 2;
  const BOTTOM = PAD_TOP + H;
  const x0 = (i: number) => PAD_X + i * STEP;
  const cx = (i: number) => x0(i) + W / 2;
  return {
    w: W,
    node: (i) => ({ x: x0(i), y: PAD_TOP }),
    edge(a, b) {
      if (b === a + 1) return `M ${x0(a) + W} ${CY} L ${x0(b) - 3} ${CY}`;
      // Forward past a node: arc over the top.
      if (b > a) return `M ${cx(a)} ${PAD_TOP} C ${cx(a)} 0, ${cx(b)} 0, ${cx(b)} ${PAD_TOP - 2}`;
      // Backward (a reviewer sends work back): arc underneath.
      const depth = BOTTOM + 22 + Math.min(3, a - b) * 6;
      return `M ${cx(a)} ${BOTTOM} C ${cx(a)} ${depth}, ${cx(b)} ${depth}, ${cx(b)} ${BOTTOM + 3}`;
    },
    size: (n, hasBack) => ({ width: PAD_X * 2 + (n - 1) * STEP + W, height: BOTTOM + (hasBack ? 44 : 8) }),
  };
})();

export const VERTICAL: Layout = (() => {
  const W = 176;
  const STEP = H + 18;
  const PAD_X = 22;
  const top = (i: number) => 6 + i * STEP;
  const cy = (i: number) => top(i) + H / 2;
  const cx = PAD_X + W / 2;
  return {
    w: W,
    node: (i) => ({ x: PAD_X, y: top(i) }),
    edge(a, b) {
      if (b === a + 1) return `M ${cx} ${top(a) + H} L ${cx} ${top(b) - 3}`;
      // Forward past a node: arc down the left side.
      if (b > a) return `M ${PAD_X} ${cy(a)} C 2 ${cy(a)}, 2 ${cy(b)}, ${PAD_X - 2} ${cy(b)}`;
      // Backward: arc up the right side.
      const out = PAD_X + W + 22 + Math.min(3, a - b) * 6;
      return `M ${PAD_X + W} ${cy(a)} C ${out} ${cy(a)}, ${out} ${cy(b)}, ${PAD_X + W + 3} ${cy(b)}`;
    },
    size: (n, hasBack) => ({ width: PAD_X + W + (hasBack ? 48 : 8), height: 12 + (n - 1) * STEP + H }),
  };
})();

function clip(s: string, max = 18) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function subline(n: AgentNode, state: NodeState, timing?: NodeTiming): string {
  if (timing?.line && state !== 'waiting') return timing.line;
  switch (state) {
    case 'active':
      return 'working';
    case 'done':
      return '✓ done';
    case 'skipped':
      return 'skipped';
    case 'failed':
      return 'failed';
    default:
      if (n.sub) return n.conditional ? `${n.sub} · if needed` : n.sub;
      return n.conditional ? 'if needed' : 'waiting';
  }
}

const STATE_WORD: Record<NodeState, string> = {
  waiting: 'waiting',
  active: 'working now',
  done: 'done',
  skipped: 'skipped',
  failed: 'failed',
};

export const AgentGraph = memo(function AgentGraph({
  graph,
  states,
  handoff,
  vertical = false,
  timings,
  selectable,
  onSelect,
}: {
  graph: Graph;
  states: Record<string, NodeState>;
  handoff: Handoff | null;
  vertical?: boolean;
  timings?: Record<string, NodeTiming>;
  /** Agents whose node opens their activity (they have a step that started). */
  selectable?: ReadonlySet<string>;
  onSelect?: (ref: string) => void;
}) {
  const L = vertical ? VERTICAL : HORIZONTAL;
  const W = L.w;
  const edgePath = (a: number, b: number) => L.edge(a, b);
  const uid = useId().replace(/:/g, '');
  const index = new Map(graph.nodes.map((n, i) => [n.ref, i]));
  const hasBack = graph.edges.some((e) => e.kind === 'sendback') || (handoff?.kind === 'sendback');
  const { width, height } = L.size(graph.nodes.length, hasBack);

  // Only animate handoffs that happen after the lane mounted, not the
  // history a snapshot replays on load.
  const firstSeq = useRef(handoff?.seq ?? 0);
  const [cometSeq, setCometSeq] = useState<number | null>(null);
  useEffect(() => {
    if (handoff && handoff.seq > firstSeq.current) setCometSeq(handoff.seq);
  }, [handoff]);

  const lastFrom = handoff ? index.get(handoff.from) : undefined;
  const lastTo = handoff ? index.get(handoff.to) : undefined;
  const lastPath = lastFrom !== undefined && lastTo !== undefined ? edgePath(lastFrom, lastTo) : null;
  const lastIsStatic = graph.edges.some(
    (e) => handoff && e.from === handoff.from && e.to === handoff.to,
  );
  const activeRef = Object.entries(states).find(([, s]) => s === 'active')?.[0];

  const label = `Agents: ${graph.nodes.map((n) => `${n.label} ${STATE_WORD[states[n.ref] ?? 'waiting']}`).join(', ')}.${
    handoff ? ` Last move: ${handoff.kind === 'sendback' ? 'sent back from' : 'handed off from'} ${handoff.from} to ${handoff.to}.` : ''
  }`;

  const canSelect = (ref: string) => Boolean(onSelect && selectable?.has(ref));
  // Clickable nodes need to stay in the accessibility tree, which an
  // `img` role would hide.
  const anySelectable = graph.nodes.some((n) => canSelect(n.ref));

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      style={vertical ? { maxWidth: width, margin: "0 auto" } : { minWidth: graph.nodes.length * 104, maxWidth: width * 1.15 }}
      role={anySelectable ? 'group' : 'img'}
      aria-label={label}
      className="block h-auto"
    >
      <defs>
        {(['muted', 'accent', 'energy'] as const).map((tone) => (
          <marker
            key={tone}
            id={`${uid}-${tone}`}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path
              d="M0,0 L8,4 L0,8 z"
              className={tone === 'muted' ? 'fill-hair-strong' : tone === 'accent' ? 'fill-accent' : 'fill-energy'}
            />
          </marker>
        ))}
      </defs>

      {/* Static edges from the lifecycle. */}
      {graph.edges.map((e) => {
        const a = index.get(e.from);
        const b = index.get(e.to);
        if (a === undefined || b === undefined) return null;
        const isLast = handoff && handoff.from === e.from && handoff.to === e.to;
        const intoActive = e.kind === 'handoff' && e.to === activeRef && isLast;
        const tone = isLast ? (handoff!.kind === 'sendback' ? 'energy' : 'accent') : 'muted';
        return (
          <path
            key={`${e.from}-${e.to}`}
            d={edgePath(a, b)}
            fill="none"
            strokeWidth={isLast ? 2 : 1.25}
            strokeDasharray={e.kind === 'sendback' && !isLast ? '4 4' : undefined}
            markerEnd={`url(#${uid}-${tone})`}
            className={clsx(
              tone === 'muted' ? 'stroke-hair-strong' : tone === 'accent' ? 'stroke-accent' : 'stroke-energy',
              intoActive && styles.flow,
            )}
          />
        );
      })}

      {/* A handoff the lifecycle doesn't draw (e.g. jumping past a node). */}
      {handoff && lastPath && !lastIsStatic && (
        <path
          d={lastPath}
          fill="none"
          strokeWidth={2}
          markerEnd={`url(#${uid}-${handoff.kind === 'sendback' ? 'energy' : 'accent'})`}
          className={handoff.kind === 'sendback' ? 'stroke-energy' : 'stroke-accent'}
        />
      )}

      {/* The travelling pulse for the latest handoff. */}
      {cometSeq !== null && handoff && cometSeq === handoff.seq && lastPath && (
        <path
          key={cometSeq}
          d={lastPath}
          pathLength={100}
          fill="none"
          strokeWidth={5}
          strokeLinecap="round"
          className={clsx(styles.comet, handoff.kind === 'sendback' ? 'stroke-energy' : 'stroke-accent')}
          onAnimationEnd={() => setCometSeq(null)}
        />
      )}

      {graph.nodes.map((n, i) => {
        const state = states[n.ref] ?? 'waiting';
        const timing = timings?.[n.ref];
        const clickable = canSelect(n.ref);
        const open = () => onSelect?.(n.ref);
        return (
          <g
            key={n.ref}
            transform={`translate(${L.node(i).x} ${L.node(i).y})`}
            {...(clickable
              ? {
                  role: 'button',
                  tabIndex: 0,
                  'aria-label': `${n.label}, ${STATE_WORD[state]}. Show what it ${state === 'active' ? 'is doing' : 'did'}.`,
                  'aria-haspopup': 'dialog' as const,
                  className: styles.node,
                  onClick: open,
                  onKeyDown: (e: KeyboardEvent<SVGGElement>) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      open();
                    }
                  },
                }
              : {})}
          >
            <title>{`${n.label}${n.sub ? ` (${n.sub})` : ''}: ${STATE_WORD[state]}${n.conditional ? ', runs only when its paths change' : ''}${timing?.detail ? `. ${timing.detail}` : ''}${clickable ? '. Click to see its tool calls.' : ''}`}</title>
            {clickable && (
              <rect
                x={-3}
                y={-3}
                width={W + 6}
                height={H + 6}
                rx={9}
                fill="none"
                strokeWidth={2}
                className={clsx('stroke-accent', styles.focus)}
              />
            )}
            {state === 'active' && (
              <rect
                x={-5}
                y={-5}
                width={W + 10}
                height={H + 10}
                rx={11}
                className={clsx('fill-accent-soft stroke-accent', styles.halo)}
                strokeWidth={3}
              />
            )}
            <rect
              width={W}
              height={H}
              rx={7}
              strokeWidth={state === 'active' ? 2 : 1.25}
              strokeDasharray={state === 'skipped' || (state === 'waiting' && n.conditional) ? '4 3' : undefined}
              className={clsx(
                state === 'active' && 'fill-accent-tint stroke-accent',
                state === 'done' && 'fill-paper stroke-positive',
                state === 'failed' && 'fill-paper stroke-energy',
                (state === 'waiting' || state === 'skipped') && 'fill-paper stroke-hair-strong',
              )}
            />
            <text
              x={W / 2}
              y={20}
              textAnchor="middle"
              className={clsx(
                'text-[12.5px] font-semibold',
                state === 'waiting' || state === 'skipped' ? 'fill-ink-3' : 'fill-ink',
              )}
            >
              {clip(n.label, vertical ? 24 : 18)}
            </text>
            <text
              x={W / 2}
              y={35}
              textAnchor="middle"
              className={clsx(
                'font-mono text-[9.5px]',
                state === 'active' && 'fill-accent-deep',
                state === 'done' && 'fill-positive-deep',
                state === 'failed' && 'fill-energy-deep',
                (state === 'waiting' || state === 'skipped') && 'fill-muted',
              )}
            >
              {clip(subline(n, state, timing), lineMax(vertical))}
            </text>
          </g>
        );
      })}
    </svg>
  );
});
