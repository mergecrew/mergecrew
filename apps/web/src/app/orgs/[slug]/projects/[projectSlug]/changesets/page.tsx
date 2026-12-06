import { apiOr404 } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { Card, LinkButton, PageHead, Tile } from '@/components/ui';
import {
  ChangesetList,
  countChangesets,
  type ChangesetListResponse,
} from '@/components/changeset-list';

const PAGE_SIZE = 50;

export default async function ChangesetsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; projectSlug: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug, projectSlug } = await params;
  const rawPage = Number((await searchParams)?.page);
  const page = Number.isInteger(rawPage) && rawPage > 1 ? rawPage : 1;
  const session = await requireSession();
  const list = await apiOr404<ChangesetListResponse>(
    `/v1/orgs/${slug}/projects/${projectSlug}/changesets?limit=${PAGE_SIZE}&page=${page}`,
    { session },
  );
  const items = list.items ?? [];
  const total = list.total ?? items.length;
  const pageSize = list.pageSize ?? PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const base = `/orgs/${slug}/projects/${projectSlug}/changesets`;
  const pageHref = (n: number) => (n <= 1 ? base : `${base}?page=${n}`);

  // Counts cover every changeset, not just this page.
  const counts = {
    open: countChangesets(list, items, ['open', 'in_review']),
    attention: countChangesets(list, items, [
      'ci_failing',
      'changes_requested',
      'blocked',
      'tests_failed',
    ]),
    merged: countChangesets(list, items, ['merged', 'shipped']),
  };

  return (
    <main className="mx-auto max-w-[1280px] px-4 py-5 sm:px-9 sm:py-7">
      <PageHead
        crumb={[
          { label: slug, href: `/orgs/${slug}` },
          { label: projectSlug, href: `/orgs/${slug}/projects/${projectSlug}` },
          { label: 'Changesets' },
        ]}
        title="Changesets"
        meta="Each changeset is one change the agents made: the task, the code, the review and its pull request."
      />

      <section className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile k="Total" v={String(total)} />
        <Tile k="Open" v={String(counts.open)} accent />
        <Tile k="Needs attention" v={String(counts.attention)} energy />
        <Tile k="Merged" v={String(counts.merged)} positive />
      </section>

      <Card>
        {items.length === 0 ? (
          <div className="p-5 text-[13px] text-muted">
            No changesets yet. When a run finishes a task, its change shows up here.
          </div>
        ) : (
          <ChangesetList items={items} slug={slug} projectSlug={projectSlug} />
        )}
      </Card>

      {pages > 1 && (
        <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3">
          {page > 1 ? (
            <LinkButton href={pageHref(page - 1)} variant="ghost" size="sm">
              ← Newer
            </LinkButton>
          ) : (
            <span />
          )}
          <span className="font-mono text-[12px] text-muted">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <LinkButton href={pageHref(page + 1)} variant="ghost" size="sm">
              Older →
            </LinkButton>
          ) : (
            <span />
          )}
        </nav>
      )}
    </main>
  );
}
