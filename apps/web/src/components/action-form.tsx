'use client';

import { useActionState, type ReactNode } from 'react';
import type { ActionState } from '@/lib/action-result';
import { FormError } from './form-error';

/**
 * A `<form>` bound to a server action that returns an `ActionResult`
 * (or redirects). Shows the failure inline under the fields instead of
 * crashing the page, for server-rendered forms that have no client
 * state of their own.
 */
export function ActionForm({
  action,
  children,
  className,
  errorClassName,
}: {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  children: ReactNode;
  className?: string;
  errorClassName?: string;
}) {
  const [state, formAction] = useActionState(action, null);
  return (
    <form action={formAction} className={className}>
      {children}
      <FormError message={state && !state.ok ? state.error : null} className={errorClassName} />
    </form>
  );
}
