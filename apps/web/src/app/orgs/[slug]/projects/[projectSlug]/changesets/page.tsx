import { apiOr404 } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { Card, PageHead, Tile } from '@/components/ui';
import { ChangesetList, type ChangesetListItem } from '@/components/changeset-list';
import { statusView } from '@/lib/changeset-view';

export default async function ChangesetsPage({
  params,
}: {
  params: Promise<{ slug: string; projectSlug: string }>;
}) {
  const { slug, projectSlug } = await params;
  const session = await requireSession();
  const list = await apiOr404<{ items: ChangesetListItem[] }>(
    `/v1/orgs/${slug}/projects/${projectSlug}/changesets`,
    { session },
  );
  const items = list.items ?? [];

  const counts = items.reduce(
    (acc, c) => {
      const k = statusView(c).key;
      if (['open', 'in_review'].includes(k)) acc.open += 1;
      if (['ci_failing', 'changes_requested', 'blocked', 'tests_failed'].includes(k)) acc.attention += 1;
      if (['merged', 'shipped'].includes(k)) acc.merged += 1;
      return acc;
    },
    { open: 0, attention: 0, merged: 0 },
  );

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
        <Tile k="Total" v={String(items.length)} />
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
    </main>
  );
}
