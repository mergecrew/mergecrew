import type { ReactNode } from 'react';
import Link from 'next/link';
import { Card } from './ui';
import { relativeTime } from '@/lib/format';
import type { ProjectChecklist } from '@/lib/project-checklist';

/**
 * The project overview's setup card (#269, #874). Lists what still
 * stops runs, straight from the project's run readiness, each with a
 * link to where it's fixed. Once everything is set up and no run has
 * happened yet, it offers the first run instead. Nothing renders after
 * that.
 */
export function OnboardingChecklist({
  checklist,
  lastSkippedAt,
  runNow,
  wizardHref,
}: {
  checklist: ProjectChecklist;
  lastSkippedAt: string | null;
  /** The Run now control, for the first run. */
  runNow?: ReactNode;
  /** The org setup wizard, while it's unfinished and covers this project. */
  wizardHref?: string | null;
}) {
  if (checklist.kind === 'none') return null;

  if (checklist.kind === 'first_run') {
    return (
      <Card className="border-accent bg-accent-tint">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="m-0 font-medium text-ink">Trigger your first run</h2>
            <p className="mt-0.5 text-sm text-ink-2">
              This project is set up. Start a run now to watch the agents work, or wait for the
              schedule.
            </p>
          </div>
          {runNow}
        </div>
      </Card>
    );
  }

  const { items, ready } = checklist;
  return (
    <Card className="border-warn bg-warn/20">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="m-0 font-medium text-ink">Finish setting up this project</h2>
          <p className="mt-0.5 text-sm text-ink-2">
            {ready} of {items.length} ready · runs can&apos;t start until the rest are done.
            {wizardHref && (
              <>
                {' '}
                <Link
                  href={wizardHref}
                  className="text-ink underline-offset-[3px] hover:text-accent hover:underline"
                >
                  Continue the setup wizard →
                </Link>
              </>
            )}
          </p>
        </div>
        {lastSkippedAt && (
          <p className="m-0 text-xs text-ink-2">
            The schedule last skipped this project {relativeTime(lastSkippedAt)}.
          </p>
        )}
      </div>

      <ul className="mt-3 list-none space-y-1.5 p-0">
        {items.map((item) => (
          <li key={item.key} className="flex items-start gap-2 text-sm">
            <span
              aria-hidden
              className={
                item.done
                  ? 'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-positive text-[10px] font-bold text-paper'
                  : 'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 border-warn'
              }
            >
              {item.done ? '✓' : ''}
            </span>
            <div className="min-w-0 flex-1">
              <div className={item.done ? 'text-ink-3 line-through' : 'font-medium text-ink'}>
                <span className="sr-only">{item.done ? 'Done: ' : 'To do: '}</span>
                {item.title}
              </div>
              {!item.done && item.reason && <div className="text-xs text-ink-2">{item.reason}</div>}
              {!item.done && item.href && (
                <Link
                  href={item.href}
                  className="text-xs text-ink underline decoration-dotted hover:opacity-80"
                >
                  {item.cta}
                </Link>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
