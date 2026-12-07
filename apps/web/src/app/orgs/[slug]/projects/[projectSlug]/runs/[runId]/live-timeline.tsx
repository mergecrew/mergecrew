'use client';

import { useEffect, useRef, useState } from 'react';
import { runbookLinkFor } from '@/lib/runbook-links';
import { timelinePrLinkFor } from '@/lib/pr-links';
import { LocalTime } from '@/components/local-time';

export interface Ev {
  id: string;
  type: string;
  occurredAt: string;
  payload?: any;
  actor?: any;
}

/**
 * Static, no-SSE timeline renderer. Used by `?replayMode=1` to assert
 * that the live + replay views render the same data without diverging
 * because of streaming-only state. Shares the same row markup as
 * LiveTimeline so any visual delta is a real bug.
 */
export function ReplayTimeline({ events }: { events: Ev[] }) {
  return <TimelineRows events={events} />;
}

export function LiveTimeline({ initial, streamUrl }: { initial: Ev[]; streamUrl: string }) {
  const [events, setEvents] = useState<Ev[]>(initial);
  const seen = useRef(new Set(initial.map((e) => e.id)));

  useEffect(() => {
    const es = new EventSource(streamUrl, { withCredentials: true });
    const onMsg = (ev: MessageEvent) => {
      try {
        const e = JSON.parse(ev.data) as Ev;
        if (seen.current.has(e.id)) return;
        seen.current.add(e.id);
        setEvents((prev) => [...prev, e]);
      } catch {
        /* ignore */
      }
    };
    es.addEventListener('timeline', onMsg as any);
    return () => {
      es.removeEventListener('timeline', onMsg as any);
      es.close();
    };
  }, [streamUrl]);

  return <TimelineRows events={events} />;
}

function TimelineRows({ events }: { events: Ev[] }) {
  return (
    <ol className="space-y-1">
      {events.map((e) => {
        const link = runbookLinkFor(e) ?? timelinePrLinkFor(e);
        return (
          <li key={e.id} className="flex gap-3 text-sm">
            <span className="text-muted-2 w-36 shrink-0 whitespace-nowrap font-mono">
              <LocalTime value={e.occurredAt} />
            </span>
            <span className="font-mono text-xs text-muted w-44 shrink-0">{e.type}</span>
            <span className="text-ink">
              {briefFor(e)}
              {link && (
                <>
                  {' '}
                  <a
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-accent underline decoration-dotted hover:opacity-80"
                  >
                    {link.label}
                  </a>
                </>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function briefFor(e: Ev): string {
  const p = e.payload ?? {};
  switch (e.type) {
    case 'AGENT_TOOL_CALL':
      return `${p.name}${p.brief ? ` — ${p.brief}` : ''}${p.isError ? ' (error)' : ''}`;
    case 'WORKFLOW_STARTED':
      return `start ${p.workflowId}`;
    case 'WORKFLOW_COMPLETED':
      return `done ${p.workflowId ?? ''}${p.reason ? ` — ${p.reason}` : ''}`;
    case 'AGENT_STEP_STARTED':
      return `agent ${p.agentRef ?? ''}`;
    case 'RUN_PAUSED_RATE_LIMIT':
      return `paused (rate-limit)`;
    case 'CHANGESET_PROMOTED':
      return `promoted ${p.changesetId}`;
    case 'CHANGESET_OPENED':
      return `opened PR${p.prNumber ? ` #${p.prNumber}` : ''}${p.branch ? ` from ${p.branch}` : ''}`;
    case 'CHANGESET_MERGED':
      return `merged PR${p.prNumber ? ` #${p.prNumber}` : ''}`;
    case 'BRANCH_UPDATE_STARTED':
      return `updating PR${p.prNumber ? ` #${p.prNumber}` : ''} with ${p.baseBranch ?? 'its base'}${p.attempt ? ` (attempt ${p.attempt})` : ''}`;
    case 'BRANCH_UPDATE_PUSHED':
      return `pushed the updated PR${p.prNumber ? ` #${p.prNumber}` : ''}`;
    case 'BRANCH_UPDATE_GAVE_UP':
      return `stopped updating PR${p.prNumber ? ` #${p.prNumber}` : ''} — ${p.reason ?? 'gave up'}${p.handedBack ? ' (handed back to the owner)' : ''}`;
    case 'CHANGESET_AUTO_PROMOTED':
      return `auto-promoted via rule "${p.ruleName}" (PR #${p.prNumber})`;
    default:
      return JSON.stringify(p).slice(0, 200);
  }
}
