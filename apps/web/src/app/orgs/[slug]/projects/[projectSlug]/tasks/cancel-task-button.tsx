'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui';
import { cancelTaskAction } from './actions';

/** Two-step cancel for a queued task: "Cancel" → "Cancel this task?" Yes / Keep. */
export function CancelTaskButton({
  slug,
  projectSlug,
  intentId,
  title,
}: {
  slug: string;
  projectSlug: string;
  intentId: string;
  title: string;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!confirming) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => setConfirming(true)}
        aria-label={`Cancel task: ${title}`}
      >
        Cancel
      </Button>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2" role="group" aria-label="Confirm cancel">
        <span className="text-[12.5px] text-ink-2">Cancel this task?</span>
        <Button
          type="button"
          variant="danger"
          size="sm"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              const r = await cancelTaskAction(slug, projectSlug, intentId);
              if (!r.ok) {
                setError(r.error);
                return;
              }
              setConfirming(false);
              router.refresh();
            })
          }
        >
          {pending ? 'Cancelling…' : 'Yes, cancel'}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirming(false)}>
          Keep
        </Button>
      </div>
      {error && (
        <p role="alert" className="m-0 max-w-[22rem] text-right text-[12px] text-energy-deep">
          {error}
        </p>
      )}
    </div>
  );
}
