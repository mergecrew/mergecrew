import type { ReactNode } from 'react';
import type { BlockedPatch, BlockedView } from '../lib/blocked-changeset';
import { UnifiedDiffText } from './unified-diff';

const STATUS_WORD: Record<string, string> = {
  added: 'new',
  removed: 'deleted',
  renamed: 'renamed',
  modified: '',
};

/**
 * What the guardrails blocked and why, the kept diff (admins), and an
 * `actions` slot for the buttons. Server-safe and free of `@/` imports.
 */
export function BlockedChangesetPanel({
  view,
  patch,
  isAdmin,
  dismissed,
  actions,
}: {
  view: BlockedView;
  /** The kept patch, fetched for admins only. */
  patch: BlockedPatch | null;
  isAdmin: boolean;
  dismissed: boolean;
  actions?: ReactNode;
}) {
  const tone = dismissed
    ? 'border-hair-strong bg-paper-2 text-ink'
    : 'border-energy bg-energy-soft text-energy-deep';
  return (
    <section
      aria-labelledby="blocked-heading"
      data-testid="blocked-panel"
      className={`border p-4 text-[13.5px] ${tone}`}
    >
      <h2 id="blocked-heading" className="m-0 text-[15px] font-medium">
        {dismissed ? `${view.headline} (dismissed)` : view.headline}
      </h2>
      {view.why.map((w, i) => (
        <p key={i} className="m-0 mt-2 leading-[1.55]">
          {w}
        </p>
      ))}

      {view.deniedHits.length > 0 && (
        <div className="mt-3">
          <div className="text-[12.5px] font-medium">Which files hit the deny-list</div>
          <table
            className="mt-1 w-full border-collapse text-left font-mono text-[12px]"
            data-testid="denied-hits"
          >
            <thead>
              <tr className="text-[11px] uppercase tracking-[0.06em] opacity-80">
                <th className="py-1 pr-3 font-normal">File</th>
                <th className="py-1 font-normal">Deny-list rule it matched</th>
              </tr>
            </thead>
            <tbody>
              {view.deniedHits.map((h, i) => (
                <tr key={i} className="border-t border-energy/30 align-top">
                  <td className="break-all py-1 pr-3">{h.path}</td>
                  <td className="break-all py-1">{h.glob}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!dismissed && <KeptDiff view={view} patch={patch} isAdmin={isAdmin} />}

      {dismissed ? (
        <p className="m-0 mt-3 text-[12.5px]">
          Dismissed. Nothing was pushed, and there is nothing more to do here.
        </p>
      ) : isAdmin ? (
        view.settingsHint && <p className="m-0 mt-3 text-[12.5px]">{view.settingsHint}</p>
      ) : (
        <p className="m-0 mt-3 text-[12.5px]" data-testid="blocked-not-admin">
          An admin of this organization can look at the change, open it anyway, run the task again
          or dismiss it.
        </p>
      )}

      {actions && <div className="mt-4">{actions}</div>}
    </section>
  );
}

function KeptDiff({
  view,
  patch,
  isAdmin,
}: {
  view: BlockedView;
  patch: BlockedPatch | null;
  isAdmin: boolean;
}) {
  if (view.kind === 'secret') return null;
  if (!isAdmin) {
    return view.patchKept ? (
      <p className="m-0 mt-3 text-[12.5px]">
        Mergecrew kept the diff of this change. Admins can look at it here.
      </p>
    ) : null;
  }
  if (!patch || !patch.kept) {
    const notKept = !view.patchKept || patch?.missingReason === 'not_kept';
    return (
      <p className="m-0 mt-3 text-[12.5px]" data-testid="diff-not-kept">
        {notKept
          ? "The diff of this change wasn't kept: it was blocked before Mergecrew started saving blocked changes. The work can't be recovered, but you can run the task again or dismiss it."
          : "The kept diff can't be read right now, so it can't be shown or opened as a pull request. Try again later."}
      </p>
    );
  }
  return (
    <div className="mt-3" data-testid="kept-diff">
      <div className="text-[12.5px] font-medium">
        The change the agents made (kept, never pushed)
      </div>
      <ul className="m-0 mt-1 list-none divide-y divide-hair-2 border border-hair bg-paper p-0 text-ink">
        {patch.files.map((f) => (
          <li
            key={`${f.oldPath ?? ''}>${f.path}`}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 font-mono text-[12px]"
          >
            <span className="min-w-0 flex-1 break-all">
              {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
              {STATUS_WORD[f.status] && (
                <span className="ml-2 text-[11px] uppercase tracking-[0.06em] text-muted">
                  {STATUS_WORD[f.status]}
                </span>
              )}
            </span>
            {f.deniedGlob && (
              <span
                className="border border-energy px-1 text-[11px] text-energy-deep"
                title="Deny-list rule it matched"
              >
                denied by {f.deniedGlob}
              </span>
            )}
            {f.secret && (
              <span className="border border-energy bg-energy px-1 text-[11px] text-white">
                secret file
              </span>
            )}
            <span className="shrink-0 whitespace-nowrap">
              {f.binary ? (
                <span className="text-muted">binary</span>
              ) : (
                <>
                  <span className="text-positive-deep">+{f.additions}</span>{' '}
                  <span className="text-energy-deep">−{f.deletions}</span>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      <details className="mt-2 border border-hair bg-paper text-ink">
        <summary className="cursor-pointer select-none px-3 py-2 text-[13px] font-medium text-accent">
          Show the full diff
        </summary>
        <UnifiedDiffText text={patch.patch} className="max-h-[560px] border-t border-hair" />
        {patch.truncated && (
          <p className="m-0 border-t border-hair px-3 py-2 text-[12px] text-muted">
            The diff is long, so only the start is shown. The file list above covers all of it.
          </p>
        )}
      </details>
      {patch.openPrBlockedReason && (
        <p className="m-0 mt-2 text-[12.5px]" data-testid="open-pr-refused">
          The pull request can&apos;t be opened from here. {patch.openPrBlockedReason}
        </p>
      )}
    </div>
  );
}
