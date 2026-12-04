import Link from 'next/link';

export const metadata = { title: 'Not found · Mergecrew' };

/**
 * 404 for any unknown URL, and for pages whose org, project or run no
 * longer exists (`apiOr404` → `notFound()`).
 */
export default function NotFound() {
  return (
    <div className="min-h-screen bg-bg text-ink">
      <main className="mx-auto flex min-h-[60vh] max-w-xl flex-col justify-center px-6 py-16">
        <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted">404</div>
        <h1 className="mt-2 text-[26px] font-medium tracking-[-0.02em]">We couldn&apos;t find that page</h1>
        <p className="mt-3 text-[13.5px] leading-[1.55] text-ink-2">
          The link may be out of date, or the organization, project or run it points to was renamed or
          deleted. You may also not be a member of that organization.
        </p>
        <div className="mt-6">
          <Link
            href="/"
            className="inline-flex items-center border border-ink bg-ink px-[14px] py-[9px] text-[13.5px] font-medium leading-none text-paper no-underline hover:bg-ink-2"
          >
            Back to the dashboard
          </Link>
        </div>
      </main>
    </div>
  );
}
