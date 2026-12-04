import { LinkButton } from '@/components/ui';

/** What the banner needs from `GET /v1/orgs/:slug/spend-cap`. */
export interface SpendLimitState {
  exceeded?: boolean;
  message?: string | null;
}

/**
 * Shown on the org dashboard and project pages when the org reached its
 * monthly spend limit (#888): new runs don't start and runs in progress
 * stop before their next model call.
 */
export function SpendLimitBanner({ slug, spendLimit }: { slug: string; spendLimit: SpendLimitState | null }) {
  if (!spendLimit?.exceeded) return null;
  return (
    <div className="border border-energy bg-energy-soft p-4" role="status">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="text-[13.5px] font-medium text-energy-deep">Monthly spend limit reached</div>
          <p className="mt-1 text-[12.5px] text-energy-deep/80">
            {spendLimit.message ??
              "This organization reached its monthly spend limit. New runs won't start until it resets or an admin raises or turns off the limit."}
          </p>
        </div>
        <LinkButton href={`/orgs/${slug}/settings#monthly-cap`} variant="ghost">
          Spend limit settings
        </LinkButton>
      </div>
    </div>
  );
}
