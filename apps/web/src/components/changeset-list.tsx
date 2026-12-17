import Link from 'next/link';
import { relativeTime } from '@/lib/format';
import { prLinkFor } from '@/lib/pr-links';
import {
  STATUS_TONE_CLASSES,
  formatUsd,
  plural,
  statusView,
  type DisplayStatus,
} from '@/lib/changeset-view';

export { OPEN_CHANGESET_STATUSES, countChangesets } from '@/lib/changeset-view';

/** A changeset row as the list endpoint returns it. Every extra field is optional for older APIs. */
export interface ChangesetListItem {
  id: string;
  title?: string | null;
  status: string;
  updatedAt: string;
  createdAt?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  branch?: string | null;
  summary?: string | null;
  taskHeadline?: string | null;
  costUsd?: number | null;
  estimatedUsd?: string | number | null;
  filesChanged?: number | null;
  additions?: number | null;
  deletions?: number | null;
  linesChanged?: number | null;
  displayStatus?: string | null;
  pr?: { title?: string | null; mergedAt?: string | null; closedAt?: string | null } | null;
}

/**
 * The list endpoint's answer: one page of rows plus `total` and `counts`
 * (rows per display status) over every match. Older APIs sent only `items`.
 */
export interface ChangesetListResponse {
  items: ChangesetListItem[];
  total?: number;
  page?: number;
  pageSize?: number;
  counts?: Partial<Record<DisplayStatus, number>>;
}

export function changesetTitle(cs: Pick<ChangesetListItem, 'id' | 'title' | 'pr' | 'taskHeadline'>): string {
  const raw = cs.pr?.title || cs.title || cs.taskHeadline || `Changeset ${cs.id.slice(0, 8)}`;
  // PR titles often carry markdown code spans; show them as plain words.
  return raw.replace(/`([^`]+)`/g, '$1');
}

export function ChangesetStatusChip({ row }: { row: Parameters<typeof statusView>[0] }) {
  const v = statusView(row);
  return (
    <span
      title={v.explain}
      className={`inline-block whitespace-nowrap px-[8px] py-[2px] font-mono text-[10.5px] uppercase tracking-[0.06em] ${STATUS_TONE_CLASSES[v.tone]}`}
    >
      {v.label}
      <span className="sr-only">: {v.explain}</span>
    </span>
  );
}

/** "+124 −5 in 2 files", or the stored totals when GitHub's counts aren't available. */
export function DiffSize({ row }: { row: ChangesetListItem }) {
  const files = row.filesChanged;
  if (row.additions != null && row.deletions != null) {
    return (
      <span className="whitespace-nowrap">
        <span className="text-positive-deep">+{row.additions}</span>{' '}
        <span className="text-energy-deep">−{row.deletions}</span>
        {files != null && <span className="text-muted"> in {plural(files, 'file')}</span>}
        <span className="sr-only">
          {' '}
          ({row.additions} lines added, {row.deletions} removed)
        </span>
      </span>
    );
  }
  if (files != null) {
    return (
      <span className="whitespace-nowrap">
        {plural(files, 'file')}
        {row.linesChanged != null && ` · ${plural(row.linesChanged, 'line')} changed`}
      </span>
    );
  }
  return null;
}

/**
 * Changesets as readable rows: status, a human title, a one-line
 * summary, then PR link, size, cost and when. The whole row opens the
 * changeset; the PR link is a separate target so it opens GitHub.
 */
export function ChangesetList({
  items,
  slug,
  projectSlug,
  compact = false,
}: {
  items: ChangesetListItem[];
  slug: string;
  projectSlug: string;
  compact?: boolean;
}) {
  return (
    <ul className="m-0 list-none p-0">
      {items.map((cs, i) => {
        const pr = prLinkFor(cs.prUrl, cs.prNumber);
        const cost = formatUsd(cs.costUsd ?? cs.estimatedUsd);
        const when = cs.pr?.mergedAt ?? cs.updatedAt;
        const whenLabel = cs.pr?.mergedAt ? 'merged' : 'updated';
        const title = changesetTitle(cs);
        return (
          <li
            key={cs.id}
            className={`relative hover:bg-paper-2 focus-within:bg-paper-2 ${
              i < items.length - 1 ? 'border-b border-hair-2' : ''
            } ${compact ? 'px-4 py-3' : 'px-4 py-4 sm:px-5'}`}
          >
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <ChangesetStatusChip row={cs} />
                </div>
                <Link
                  href={`/orgs/${slug}/projects/${projectSlug}/changesets/${cs.id}`}
                  className={`block font-medium leading-snug tracking-[-0.005em] text-ink no-underline after:absolute after:inset-0 after:content-[''] focus-visible:outline-hidden focus-visible:after:outline-solid focus-visible:after:outline-2 focus-visible:after:outline-accent ${
                    compact ? 'text-[13.5px]' : 'text-[14.5px]'
                  } line-clamp-2`}
                >
                  {title}
                </Link>
                {cs.summary && (
                  <p
                    className={`m-0 mt-1 text-ink-2 ${compact ? 'line-clamp-1 text-[12.5px]' : 'line-clamp-2 text-[13px] sm:line-clamp-1'}`}
                  >
                    {cs.summary}
                  </p>
                )}
                <div className="mt-[6px] flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11.5px] text-muted">
                  {pr && (
                    <a
                      href={pr.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={`Open ${pr.label} on GitHub`}
                      className="relative z-10 text-accent underline decoration-dotted hover:text-accent-deep"
                    >
                      {pr.number != null ? `#${pr.number}` : 'PR'} ↗
                    </a>
                  )}
                  <DiffSize row={cs} />
                  <span className="whitespace-nowrap">
                    {whenLabel} {relativeTime(when)}
                  </span>
                </div>
              </div>
              <div className="shrink-0 pt-[2px] text-right font-mono text-[12.5px] text-ink">
                {cost ? (
                  <span title="What the agents spent on this change">{cost}</span>
                ) : (
                  <span className="text-muted-2" aria-label="No cost recorded">
                    —
                  </span>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
