import clsx from 'clsx';

/**
 * Inline error under a form: why the last submit failed, in words the
 * API or the action chose. Announced to screen readers. Renders nothing
 * without a message.
 */
export function FormError({ message, className }: { message: string | null | undefined; className?: string }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className={clsx(
        'm-0 border border-energy bg-energy-soft px-3 py-2 text-[13px] leading-[1.5] text-energy-deep',
        className,
      )}
    >
      {message}
    </p>
  );
}
