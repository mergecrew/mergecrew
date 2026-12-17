'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { Button } from './ui';

export type ErrorPageProps = {
  error: Error & { digest?: string };
  reset: () => void;
  /** Re-fetches the server components as well (Next 16+). */
  retry?: () => void;
};

/**
 * What a route error boundary shows instead of Next's bare "Application
 * error" page: what happened, a retry, and a way back. Production builds
 * hide server error messages, so the reference id (`digest`) is what an
 * operator can match against the server logs.
 */
export function ErrorView({
  error,
  reset,
  retry,
  backHref,
  backLabel,
}: ErrorPageProps & { backHref: string; backLabel: string }) {
  useEffect(() => {
    // Leave a trace in the browser console for whoever is debugging.
    console.error(error);
  }, [error]);

  return (
    <main className="mx-auto flex min-h-[60vh] max-w-xl flex-col justify-center px-6 py-16 text-ink">
      <div className="font-mono text-[11px] uppercase tracking-widest text-muted">
        Something went wrong
      </div>
      <h1 className="mt-2 text-[26px] font-medium tracking-[-0.02em]">
        This page couldn&apos;t load
      </h1>
      <p className="mt-3 text-[13.5px] leading-[1.55] text-ink-2">
        The request failed before the page could render. It may be temporary: try again, or go back
        and pick up from there. Nothing you saved before this was lost.
      </p>
      {error.digest && (
        <p className="mt-3 text-[12.5px] text-muted">
          Reference: <code className="font-mono">{error.digest}</code>
        </p>
      )}
      <div className="mt-6 flex flex-wrap gap-3">
        <Button variant="primary" type="button" onClick={() => (retry ?? reset)()}>
          Try again
        </Button>
        <Link
          href={backHref}
          className="inline-flex items-center border border-ink px-[14px] py-[9px] text-[13.5px] font-medium leading-none text-ink no-underline hover:bg-paper"
        >
          {backLabel}
        </Link>
      </div>
    </main>
  );
}
