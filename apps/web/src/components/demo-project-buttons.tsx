'use client';

import { useActionState, useId, useState } from 'react';
import { Button } from './ui';
import {
  addDemoProjectAction,
  deleteDemoProjectAction,
  type DemoActionState,
} from './demo-project-actions';

const INITIAL: DemoActionState = { error: null };

/** "Add the demo project" button for the empty projects state (#955). */
export function AddDemoProjectButton({ orgSlug }: { orgSlug: string }) {
  const [state, formAction, pending] = useActionState(
    addDemoProjectAction.bind(null, orgSlug),
    INITIAL,
  );
  return (
    <form action={formAction} className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
      <Button type="submit" variant="ghost" disabled={pending}>
        {pending ? 'Adding…' : 'Add demo project'}
      </Button>
      {state.error && (
        <p role="alert" className="m-0 max-w-[32ch] text-xs text-energy-deep">
          {state.error}
        </p>
      )}
    </form>
  );
}

/**
 * "Delete demo project" with an inline confirmation step (#955). The
 * first click only asks; the second, explicit button deletes.
 */
export function DeleteDemoProjectButton({ orgSlug }: { orgSlug: string }) {
  const [confirming, setConfirming] = useState(false);
  const [state, formAction, pending] = useActionState(
    deleteDemoProjectAction.bind(null, orgSlug),
    INITIAL,
  );
  const promptId = useId();

  if (!confirming) {
    return (
      <Button type="button" variant="danger" onClick={() => setConfirming(true)}>
        Delete demo project
      </Button>
    );
  }

  return (
    <form
      action={formAction}
      role="group"
      aria-labelledby={promptId}
      className="space-y-3 border border-energy bg-paper p-4"
    >
      <p id={promptId} className="m-0 text-[13.5px] text-ink">
        Delete the demo project? Its sample run and changes go with it. Your own projects
        aren&apos;t affected, and you can add the demo back later from the projects page.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="danger" disabled={pending} autoFocus>
          {pending ? 'Deleting…' : 'Yes, delete demo project'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={() => setConfirming(false)}
        >
          Cancel
        </Button>
      </div>
      {state.error && (
        <p role="alert" className="m-0 text-xs text-energy-deep">
          {state.error}
        </p>
      )}
    </form>
  );
}
