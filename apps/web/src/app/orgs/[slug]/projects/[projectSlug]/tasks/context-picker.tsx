'use client';

import { useId, useMemo, useState, useTransition } from 'react';
import { Check, ChevronRight, FileText, Folder, Plus, Search, X } from 'lucide-react';
import { clsx } from 'clsx';
import { Button } from '@/components/ui';
import {
  baseName,
  childrenOf,
  contextValue,
  crumbs,
  searchTree,
  type RepoTreeEntry,
} from '@/lib/tasks';
import { loadRepoTreeAction, type RepoTree } from './actions';

/**
 * Pick markdown files or folders from the connected repo as context for
 * a task. The tree is loaded on first open, through the API (which uses
 * the project's own GitHub App binding), and browsed / searched locally.
 */
export function ContextPicker({
  slug,
  projectSlug,
  value,
  onChange,
  max,
  disabled,
}: {
  slug: string;
  projectSlug: string;
  value: string[];
  onChange: (next: string[]) => void;
  max: number;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tree, setTree] = useState<RepoTree | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dir, setDir] = useState('');
  const [query, setQuery] = useState('');
  const [loading, startLoading] = useTransition();
  const searchId = useId();
  const listId = useId();

  const entries = tree?.entries ?? [];
  const rows = useMemo(
    () => (query.trim() ? searchTree(entries, query) : childrenOf(entries, dir)),
    [entries, query, dir],
  );
  const full = value.length >= max;

  function load() {
    setError(null);
    startLoading(async () => {
      const r = await loadRepoTreeAction(slug, projectSlug);
      if (r.ok) setTree(r.data);
      else setError(r.error);
    });
  }

  function openPicker() {
    setOpen(true);
    if (!tree && !loading) load();
  }

  function toggle(e: RepoTreeEntry) {
    const v = contextValue(e);
    if (value.includes(v)) onChange(value.filter((x) => x !== v));
    else if (!full) onChange([...value, v]);
  }

  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label="Picked files and folders">
          {value.map((p) => (
            <li
              key={p}
              className="inline-flex max-w-full items-center gap-[6px] border border-accent-soft bg-accent-tint py-[3px] pl-[8px] pr-[2px] text-[12.5px] text-accent-deep"
            >
              {p.endsWith('/') ? (
                <Folder className="h-[14px] w-[14px] shrink-0" aria-hidden />
              ) : (
                <FileText className="h-[14px] w-[14px] shrink-0" aria-hidden />
              )}
              <span className="min-w-0 break-all font-mono">{p}</span>
              <button
                type="button"
                onClick={() => onChange(value.filter((x) => x !== p))}
                disabled={disabled}
                className="inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center border-0 bg-transparent text-accent-deep hover:bg-accent-soft"
                aria-label={`Remove ${p}`}
              >
                <X className="h-[14px] w-[14px]" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}

      {!open ? (
        <div>
          <Button type="button" variant="ghost" size="sm" onClick={openPicker} disabled={disabled}>
            <Plus className="h-[14px] w-[14px]" aria-hidden />
            {value.length > 0 ? 'Add more files or folders' : 'Add files or folders from the repo'}
          </Button>
        </div>
      ) : (
        <div className="border border-hair bg-paper-2">
          <div className="flex items-center gap-2 border-b border-hair-2 p-2">
            <label htmlFor={searchId} className="sr-only">
              Search markdown files and folders
            </label>
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute left-[10px] top-1/2 h-[14px] w-[14px] -translate-y-1/2 text-muted"
                aria-hidden
              />
              <input
                id={searchId}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search, e.g. readme or docs/specs"
                aria-controls={listId}
                autoComplete="off"
                className="h-[36px] w-full border border-hair bg-paper pl-[30px] pr-3 text-[13.5px] text-ink outline-hidden focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
              />
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>

          {!query.trim() && tree && (
            <nav aria-label="Folder" className="flex flex-wrap items-center gap-1 px-3 pt-2 text-[12.5px]">
              <CrumbButton onClick={() => setDir('')} current={dir === ''}>
                {tree.repoFullName}
              </CrumbButton>
              {crumbs(dir).map((c) => (
                <span key={c.dir} className="inline-flex items-center gap-1">
                  <ChevronRight className="h-[12px] w-[12px] text-muted" aria-hidden />
                  <CrumbButton onClick={() => setDir(c.dir)} current={c.dir === dir}>
                    {c.label}
                  </CrumbButton>
                </span>
              ))}
            </nav>
          )}

          <div className="max-h-[320px] overflow-y-auto p-1" aria-busy={loading}>
            {loading && <p className="m-0 p-3 text-[13px] text-muted">Loading files from the repository…</p>}
            {error && (
              <div className="flex flex-wrap items-center gap-3 p-3 text-[13px]" role="alert">
                <span className="text-energy-deep">{error}</span>
                <Button type="button" variant="ghost" size="sm" onClick={load}>
                  Try again
                </Button>
              </div>
            )}
            {tree && !loading && rows.length === 0 && (
              <p className="m-0 p-3 text-[13px] text-muted">
                {query.trim()
                  ? 'No markdown files or folders match that search.'
                  : entries.length === 0
                    ? `No markdown files found on ${tree.ref}.`
                    : 'Nothing here.'}
              </p>
            )}
            {tree && rows.length > 0 && (
              <ul id={listId} className="m-0 list-none p-0" aria-label="Files and folders">
                {rows.map((e) => {
                  const v = contextValue(e);
                  const picked = value.includes(v);
                  return (
                    <li key={e.path} className="flex min-h-[40px] items-center gap-2 px-2">
                      {e.type === 'dir' ? (
                        <button
                          type="button"
                          onClick={() => {
                            setQuery('');
                            setDir(e.path);
                          }}
                          className="flex min-h-[36px] min-w-0 flex-1 items-center gap-2 border-0 bg-transparent p-0 text-left text-[13.5px] text-ink hover:text-accent"
                          aria-label={`Open folder ${e.path}`}
                        >
                          <Folder className="h-[15px] w-[15px] shrink-0 text-accent" aria-hidden />
                          <span className="min-w-0 break-all">
                            {query.trim() ? e.path : baseName(e.path)}
                          </span>
                        </button>
                      ) : (
                        <span className="flex min-w-0 flex-1 items-center gap-2 text-[13.5px] text-ink">
                          <FileText className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden />
                          <span className="min-w-0 break-all">{query.trim() ? e.path : baseName(e.path)}</span>
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => toggle(e)}
                        disabled={disabled || (!picked && full)}
                        aria-pressed={picked}
                        aria-label={`${picked ? 'Remove' : 'Add'} ${e.type === 'dir' ? 'folder' : 'file'} ${e.path}`}
                        className={clsx(
                          'inline-flex h-[30px] shrink-0 items-center gap-1 border px-[10px] text-[12.5px] font-medium',
                          'disabled:cursor-not-allowed disabled:opacity-40',
                          picked
                            ? 'border-accent bg-accent text-white'
                            : 'border-hair bg-paper text-ink hover:border-accent',
                        )}
                      >
                        {picked ? (
                          <>
                            <Check className="h-[13px] w-[13px]" aria-hidden /> Added
                          </>
                        ) : (
                          <>
                            <Plus className="h-[13px] w-[13px]" aria-hidden /> Add
                          </>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {tree && (
            <p className="m-0 border-t border-hair-2 px-3 py-2 text-[12px] text-muted">
              Markdown files and the folders that hold them, from {tree.repoFullName} on{' '}
              <span className="font-mono">{tree.ref}</span>. Adding a folder gives the agents everything in it.
              {full && ` You can pick up to ${max}.`}
              {tree.truncated && ' This repository is large, so some paths may be missing; search to narrow it down.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function CrumbButton({
  children,
  onClick,
  current,
}: {
  children: React.ReactNode;
  onClick: () => void;
  current: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={current ? 'location' : undefined}
      className={clsx(
        'min-h-[28px] border-0 bg-transparent px-1 font-mono text-[12px]',
        current ? 'text-ink' : 'text-accent hover:underline',
      )}
    >
      {children}
    </button>
  );
}
