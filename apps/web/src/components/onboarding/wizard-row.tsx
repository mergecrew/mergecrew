import Link from 'next/link';
import { type ReactNode } from 'react';
import { Check, Lock } from 'lucide-react';
import clsx from 'clsx';
import type { WizardRowState } from '@/lib/setup-nav';

export type WizardRowStatus = WizardRowState;

/**
 * Row chrome for the inline onboarding wizard (#455, #879). The rows
 * share one outer shape so the page reads as a single checklist:
 *
 *   - `complete` — collapsed, check icon; "Change" reopens it when allowed.
 *   - `active`   — expanded, info paragraph + form slot below. A finished
 *                  step reopened to change it keeps its check icon.
 *   - `upcoming` — collapsed, step number; opens when its turn comes.
 *   - `locked`   — collapsed, lock icon: needs the project first.
 *
 * `children` only renders for the active variant. Step labels are
 * rendered server-side so the smoke greps for "Add an LLM provider"
 * etc. match regardless of which step the user is currently on.
 */
export function WizardRow({
  index,
  label,
  status,
  done = status === 'complete',
  description,
  editHref,
  closeHref,
  children,
}: {
  index: number;
  label: string;
  status: WizardRowStatus;
  /** The step itself is finished (also when reopened to change it). */
  done?: boolean;
  description?: string;
  /** Reopen a finished step. */
  editHref?: string;
  /** Collapse a reopened step back to the next pending one. */
  closeHref?: string;
  children?: ReactNode;
}) {
  const wrapperClass = clsx(
    'border p-5 transition-colors',
    status === 'active' && 'border-accent bg-accent-tint shadow-card',
    status === 'complete' && 'border-hair bg-paper',
    (status === 'upcoming' || status === 'locked') && 'border-hair-2 bg-bg/60',
  );

  return (
    <li className={wrapperClass}>
      <div className="flex items-start gap-4">
        <div className="mt-1 shrink-0">
          {done ? (
            <span
              aria-label="complete"
              className="flex h-[26px] w-[26px] items-center justify-center bg-positive text-paper"
            >
              <Check className="h-[14px] w-[14px]" />
            </span>
          ) : status === 'active' ? (
            <span
              aria-label="active"
              className="flex h-[26px] w-[26px] items-center justify-center border-2 border-accent bg-paper font-mono text-[12px] font-semibold text-accent"
            >
              {index + 1}
            </span>
          ) : status === 'upcoming' ? (
            <span
              aria-label="to do"
              className="flex h-[26px] w-[26px] items-center justify-center border border-hair bg-paper font-mono text-[12px] text-muted"
            >
              {index + 1}
            </span>
          ) : (
            <span
              aria-label="locked"
              className="flex h-[26px] w-[26px] items-center justify-center border border-hair bg-bg text-muted"
            >
              <Lock className="h-[13px] w-[13px]" />
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-muted">
              Step {index + 1}
            </span>
            <span
              className={clsx(
                'text-[15px] font-medium tracking-[-0.005em]',
                status === 'complete' && 'text-ink-2',
                (status === 'upcoming' || status === 'locked') && 'text-muted',
              )}
            >
              {label}
            </span>
            {status === 'complete' && editHref && (
              <Link
                href={editHref}
                className="ml-auto text-[12.5px] text-ink-2 underline-offset-[3px] hover:text-accent hover:underline"
              >
                Change
              </Link>
            )}
            {status === 'active' && done && closeHref && (
              <Link
                href={closeHref}
                className="ml-auto text-[12.5px] text-ink-2 underline-offset-[3px] hover:text-accent hover:underline"
              >
                Close
              </Link>
            )}
          </div>
          {status === 'locked' && (
            <p className="m-0 text-[12.5px] text-muted">Opens once the project exists.</p>
          )}
          {status === 'active' && description && (
            <p className="text-[13.5px] leading-[1.55] text-ink-2">{description}</p>
          )}
          {status === 'active' && children && <div className="pt-1">{children}</div>}
        </div>
      </div>
    </li>
  );
}
