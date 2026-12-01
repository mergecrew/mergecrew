import { type ReactNode } from 'react';
import { LinkButton } from '@/components/ui';

/**
 * Shown at the top of a page the setup wizard linked to, so an
 * operator who came from the wizard always has an obvious way back.
 * `href` must already be validated with `safeReturnTo`.
 */
export function ContinueSetupBanner({ href, children }: { href: string; children?: ReactNode }) {
  return (
    <div
      role="status"
      className="mb-6 flex flex-col gap-3 border border-accent bg-accent-tint p-4 shadow-card sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="m-0 text-[13.5px] text-ink-2">
        {children ?? 'You came here from the setup wizard. Save this step, then pick up where you left off.'}
      </p>
      <LinkButton href={href} className="shrink-0">
        Continue setup →
      </LinkButton>
    </div>
  );
}
