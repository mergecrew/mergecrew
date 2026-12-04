'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { FormError } from './form-error';
import { startRunsAction } from './run-now-actions';

/**
 * The plain "Run now" button on the project overview: starts one run with
 * the defaults and opens it so the timeline streams in front of the
 * operator. When the run can't start (paused, setup missing, no role),
 * the API's reason shows under the button instead of crashing the page.
 */
export function RunNowForm({
  orgSlug,
  projectSlug,
  disabled = false,
  disabledReason,
}: {
  orgSlug: string;
  projectSlug: string;
  disabled?: boolean;
  disabledReason?: string;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <form
      className="flex flex-col items-end gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled) return;
        setError(null);
        startTransition(async () => {
          const r = await startRunsAction(orgSlug, projectSlug, {});
          if (!r.ok) {
            setError(r.error);
            return;
          }
          router.push(`/orgs/${orgSlug}/projects/${projectSlug}/runs/${r.data.runId}`);
        });
      }}
    >
      <button
        className="inline-flex items-center justify-center gap-2 border border-accent bg-accent px-[14px] py-[9px] text-[13.5px] font-medium leading-none text-paper transition-[transform,background-color] duration-100 hover:-translate-y-[1px] hover:border-accent-deep hover:bg-accent-deep active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:translate-y-0"
        type="submit"
        disabled={disabled || pending}
        title={disabled ? disabledReason : undefined}
        aria-disabled={disabled || pending}
      >
        {pending ? 'Starting…' : 'Run now'}
      </button>
      {disabled && disabledReason && (
        <p className="max-w-[16rem] text-right text-[11.5px] text-muted">{disabledReason}</p>
      )}
      <FormError message={error} className="max-w-[20rem] text-right text-[12px]" />
    </form>
  );
}
