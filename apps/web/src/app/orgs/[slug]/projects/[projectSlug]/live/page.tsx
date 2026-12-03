import Link from 'next/link';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { PageHead } from '@/components/ui';
import { buildAgentGraphs, type ParsedLifecycleLike } from '@/lib/live/graph';
import { DEMO_LIFECYCLE } from '@/lib/live/demo';
import type { LiveSnapshot } from '@/lib/live/types';
import { LiveBoard } from './live-board';

export const dynamic = 'force-dynamic';

/**
 * Live (#957): every active run as a lane, with the lifecycle's agents
 * drawn as a graph that lights up as work moves between them. Real data
 * comes from the `live` snapshot plus its SSE stream; `?demo=1` replays
 * a synthetic recording instead and never calls the API for runs.
 */
export default async function LivePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; projectSlug: string }>;
  searchParams: Promise<{ demo?: string }>;
}) {
  const { slug, projectSlug } = await params;
  const { demo: demoParam } = await searchParams;
  const demo = demoParam === '1';
  const session = await requireSession();

  const [lifecycle, snapshot] = demo
    ? [{ parsed: DEMO_LIFECYCLE }, null]
    : await Promise.all([
        api<{ parsed: ParsedLifecycleLike }>(`/v1/orgs/${slug}/projects/${projectSlug}/lifecycle`, {
          session,
        }).catch(() => null),
        api<LiveSnapshot>(`/v1/orgs/${slug}/projects/${projectSlug}/live`, { session }).catch(() => null),
      ]);

  const graphs = buildAgentGraphs(lifecycle?.parsed ?? null);

  return (
    <main className="mx-auto max-w-[1280px] px-4 py-5 sm:px-9 sm:py-7">
      <PageHead
        crumb={[
          { label: slug, href: `/orgs/${slug}` },
          { label: projectSlug, href: `/orgs/${slug}/projects/${projectSlug}` },
          { label: 'Live' },
        ]}
        title="Live"
        meta={
          <span>
            Watch the agents work. Each run is a lane; the agent at work glows, and a pulse travels
            along the arrow each time work moves on (or a reviewer sends it back).{' '}
            {!demo && (
              <Link href={`/orgs/${slug}/projects/${projectSlug}/live?demo=1`} className="text-accent underline decoration-dotted">
                See a demo
              </Link>
            )}
          </span>
        }
      />
      <LiveBoard orgSlug={slug} projectSlug={projectSlug} graphs={graphs} initial={snapshot} demo={demo} />
    </main>
  );
}
