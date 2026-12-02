'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

/** Minimum gap between two refreshes, so a burst of tool calls is one re-render. */
const REFRESH_EVERY_MS = 3_000;
/** Fallback poll when the event stream drops. */
const POLL_EVERY_MS = 10_000;

/**
 * Keeps the server-rendered Story fresh while the run is in progress.
 * Listens to the run's timeline stream (the same one the Raw tab uses)
 * and re-renders the page at most every few seconds when something
 * happens. If the stream fails it falls back to polling. Renders a small
 * "Live" badge with a polite live region for screen readers.
 */
export function LiveRefresh({ streamUrl }: { streamUrl: string }) {
  const router = useRouter();
  const [lastUpdate, setLastUpdate] = useState<string | null>(null);
  const last = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let poll: ReturnType<typeof setInterval> | null = null;
    const refresh = () => {
      const wait = Math.max(0, last.current + REFRESH_EVERY_MS - Date.now());
      if (pending.current) return;
      pending.current = setTimeout(() => {
        pending.current = null;
        last.current = Date.now();
        router.refresh();
        setLastUpdate(
          new Date().toLocaleTimeString([], {
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
          }),
        );
      }, wait);
    };
    const es = new EventSource(streamUrl, { withCredentials: true });
    es.addEventListener('timeline', refresh);
    es.onerror = () => {
      if (!poll) poll = setInterval(refresh, POLL_EVERY_MS);
    };
    return () => {
      es.removeEventListener('timeline', refresh);
      es.close();
      if (poll) clearInterval(poll);
      if (pending.current) clearTimeout(pending.current);
      pending.current = null;
    };
  }, [streamUrl, router]);

  return (
    <span className="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.06em] text-positive-deep">
      <span
        className="inline-block h-2 w-2 rounded-full bg-positive animate-live-pulse"
        aria-hidden
      />
      Live
      <span className="sr-only" aria-live="polite">
        {lastUpdate ? `Updated at ${lastUpdate}` : 'Updates appear as the agents work'}
      </span>
    </span>
  );
}
