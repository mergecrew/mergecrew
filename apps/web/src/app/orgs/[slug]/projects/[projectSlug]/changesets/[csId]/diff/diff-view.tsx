'use client';

import { useMemo, useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { DIFF_LINE_TONE } from '@/lib/diff-lines';
import {
  createCommentAction,
  updateCommentAction,
  deleteCommentAction,
} from './actions';

export interface DiffLine {
  type: 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  content: string;
}
export interface DiffHunk {
  oldStart: number;
  newStart: number;
  header: string;
  lines: DiffLine[];
}
export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface CommentRecord {
  id: string;
  changesetId: string;
  userId: string;
  filePath: string;
  lineRange: { startLine: number; endLine: number } | null;
  body: string;
  parentId: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  user: { id: string; name: string | null; email: string; avatarUrl: string | null };
}

interface Props {
  slug: string;
  projectSlug: string;
  csId: string;
  files: DiffFile[];
  comments: CommentRecord[];
  currentUserId: string;
}

interface Thread {
  root: CommentRecord;
  replies: CommentRecord[];
}

function buildThreads(comments: CommentRecord[]): Map<string, Thread[]> {
  const byFile = new Map<string, CommentRecord[]>();
  for (const c of comments) {
    if (!byFile.has(c.filePath)) byFile.set(c.filePath, []);
    byFile.get(c.filePath)!.push(c);
  }
  const out = new Map<string, Thread[]>();
  for (const [filePath, items] of byFile) {
    const roots = items.filter((c) => !c.parentId);
    const repliesByParent = new Map<string, CommentRecord[]>();
    for (const c of items) {
      if (c.parentId) {
        if (!repliesByParent.has(c.parentId)) repliesByParent.set(c.parentId, []);
        repliesByParent.get(c.parentId)!.push(c);
      }
    }
    const threads: Thread[] = roots.map((r) => ({
      root: r,
      replies: (repliesByParent.get(r.id) ?? []).sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      ),
    }));
    threads.sort(
      (a, b) =>
        new Date(a.root.createdAt).getTime() - new Date(b.root.createdAt).getTime(),
    );
    out.set(filePath, threads);
  }
  return out;
}

export function DiffView(props: Props) {
  const threads = useMemo(() => buildThreads(props.comments), [props.comments]);

  return (
    <div className="space-y-4">
      {props.files.length === 0 && (
        <p className="text-sm italic text-muted">No file changes returned for this PR.</p>
      )}
      {props.files.map((f) => (
        <FileBlock
          key={f.path}
          file={f}
          threads={threads.get(f.path) ?? []}
          slug={props.slug}
          projectSlug={props.projectSlug}
          csId={props.csId}
          currentUserId={props.currentUserId}
        />
      ))}
    </div>
  );
}

function FileBlock({
  file,
  threads,
  slug,
  projectSlug,
  csId,
  currentUserId,
}: {
  file: DiffFile;
  threads: Thread[];
  slug: string;
  projectSlug: string;
  csId: string;
  currentUserId: string;
}) {
  const threadsByLine = useMemo(() => {
    const m = new Map<number, Thread[]>();
    for (const t of threads) {
      const anchor = t.root.lineRange?.endLine ?? 0;
      if (!m.has(anchor)) m.set(anchor, []);
      m.get(anchor)!.push(t);
    }
    return m;
  }, [threads]);

  const [openLine, setOpenLine] = useState<number | null>(null);

  return (
    <div className="border border-hair">
      <details open>
        <summary className="flex cursor-pointer list-none items-baseline justify-between px-3 py-2 text-sm">
          <div className="flex items-baseline gap-2">
            <span className="font-mono text-ink">{file.path}</span>
            {file.oldPath && file.oldPath !== file.path && (
              <span className="text-xs text-muted">← {file.oldPath}</span>
            )}
            <StatusChip status={file.status} />
          </div>
          <div className="text-xs">
            <span className="text-positive-deep">+{file.additions}</span>{' '}
            <span className="text-energy-deep">-{file.deletions}</span>
          </div>
        </summary>

        <div className="border-t border-hair">
          {file.hunks.length === 0 ? (
            <p className="p-3 text-xs italic text-muted">
              No textual hunks (binary, rename without content change, or empty patch).
            </p>
          ) : (
            // Long lines scroll sideways; the inner `w-max min-w-full` box
            // makes every row as wide as the widest line, so row colours
            // span the whole line. The container is a size container so
            // comment threads can pin to its visible width (100cqw).
            <div className="overflow-x-auto bg-paper-2 [container-type:inline-size]">
              <div className="w-max min-w-full">
                {file.hunks.map((h, i) => (
                  <HunkBlock
                    key={i}
                    hunk={h}
                    threadsByLine={threadsByLine}
                    openLine={openLine}
                    setOpenLine={setOpenLine}
                    onCreate={(input) =>
                      createCommentAction(slug, projectSlug, csId, {
                        ...input,
                        filePath: file.path,
                      })
                    }
                    onUpdate={(commentId, patch) =>
                      updateCommentAction(slug, projectSlug, csId, commentId, patch)
                    }
                    onDelete={(commentId) =>
                      deleteCommentAction(slug, projectSlug, csId, commentId)
                    }
                    currentUserId={currentUserId}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

function HunkBlock({
  hunk,
  threadsByLine,
  openLine,
  setOpenLine,
  onCreate,
  onUpdate,
  onDelete,
  currentUserId,
}: {
  hunk: DiffHunk;
  threadsByLine: Map<number, Thread[]>;
  openLine: number | null;
  setOpenLine: (l: number | null) => void;
  onCreate: (input: { lineRange?: { startLine: number; endLine: number }; body: string; parentId?: string }) => Promise<any>;
  onUpdate: (commentId: string, patch: { body?: string; resolved?: boolean }) => Promise<any>;
  onDelete: (commentId: string) => Promise<any>;
  currentUserId: string;
}) {
  return (
    <div className="border-t border-hair-2 first:border-t-0">
      <div className={`px-3 py-1 font-mono text-[11px] ${DIFF_LINE_TONE.hunk.row}`}>
        @@ {hunk.header || `${hunk.oldStart} → ${hunk.newStart}`} @@
      </div>
      <div className="font-mono text-xs">
        {hunk.lines.map((l, i) => {
          const anchorLine = l.newLine ?? l.oldLine ?? 0;
          const threads = threadsByLine.get(anchorLine) ?? [];
          const tone = DIFF_LINE_TONE[l.type];
          return (
            <div key={i}>
              <button
                type="button"
                onClick={() => setOpenLine(openLine === anchorLine ? null : anchorLine)}
                className={`flex w-full items-baseline gap-2 px-3 py-0.5 text-left hover:shadow-[inset_3px_0_0_var(--accent)] ${l.type === 'context' ? 'hover:bg-paper' : ''} ${tone.row}`}
                title="Click to comment on this line"
              >
                <span className={`w-10 shrink-0 text-right ${tone.lineNo}`}>{l.oldLine ?? ''}</span>
                <span className={`w-10 shrink-0 text-right ${tone.lineNo}`}>{l.newLine ?? ''}</span>
                <span className={`w-3 shrink-0 select-none ${tone.marker}`}>
                  {l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}
                </span>
                <span className="whitespace-pre">{l.content || ' '}</span>
              </button>

              {threads.length > 0 && (
                <div className="sticky left-0 w-[100cqw] space-y-2 border-l-2 border-blue-300 bg-blue-50/40 px-3 py-2 dark:border-blue-800 dark:bg-blue-950/20">
                  {threads.map((t) => (
                    <ThreadView
                      key={t.root.id}
                      thread={t}
                      onReply={(body) =>
                        onCreate({
                          lineRange: { startLine: anchorLine, endLine: anchorLine },
                          body,
                          parentId: t.root.id,
                        })
                      }
                      onUpdate={onUpdate}
                      onDelete={onDelete}
                      currentUserId={currentUserId}
                    />
                  ))}
                </div>
              )}

              {openLine === anchorLine && anchorLine > 0 && (
                <div className="sticky left-0 w-[100cqw] border-l-2 border-warn bg-warn/20 px-3 py-2">
                  <Composer
                    placeholder={`Comment on line ${anchorLine}`}
                    onCancel={() => setOpenLine(null)}
                    onSubmit={async (body) => {
                      const r = await onCreate({
                        lineRange: { startLine: anchorLine, endLine: anchorLine },
                        body,
                      });
                      if (r.ok) setOpenLine(null);
                      return r;
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ThreadView({
  thread,
  onReply,
  onUpdate,
  onDelete,
  currentUserId,
}: {
  thread: Thread;
  onReply: (body: string) => Promise<any>;
  onUpdate: (commentId: string, patch: { body?: string; resolved?: boolean }) => Promise<any>;
  onDelete: (commentId: string) => Promise<any>;
  currentUserId: string;
}) {
  const [showReply, setShowReply] = useState(false);
  return (
    <div className="space-y-2 border border-hair-2 bg-paper-2 p-2">
      <CommentRow
        comment={thread.root}
        onUpdate={onUpdate}
        onDelete={onDelete}
        currentUserId={currentUserId}
      />
      {thread.replies.map((r) => (
        <CommentRow
          key={r.id}
          comment={r}
          onUpdate={onUpdate}
          onDelete={onDelete}
          currentUserId={currentUserId}
          indent
        />
      ))}
      <div className="pl-6">
        {showReply ? (
          <Composer
            placeholder="Reply…"
            onCancel={() => setShowReply(false)}
            onSubmit={async (body) => {
              const r = await onReply(body);
              if (r.ok) setShowReply(false);
              return r;
            }}
          />
        ) : (
          <button
            type="button"
            onClick={() => setShowReply(true)}
            className="text-[11px] text-muted hover:text-ink"
          >
            Reply
          </button>
        )}
      </div>
    </div>
  );
}

function CommentRow({
  comment,
  onUpdate,
  onDelete,
  currentUserId,
  indent,
}: {
  comment: CommentRecord;
  onUpdate: (commentId: string, patch: { body?: string; resolved?: boolean }) => Promise<any>;
  onDelete: (commentId: string) => Promise<any>;
  currentUserId: string;
  indent?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [pending, startTx] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const isAuthor = comment.userId === currentUserId;
  const author = comment.user.name ?? comment.user.email;

  const submitEdit = (body: string) =>
    new Promise<any>((resolve) => {
      startTx(async () => {
        const r = await onUpdate(comment.id, { body });
        if (r.ok) setEditing(false);
        else setError(r.error);
        resolve(r);
      });
    });

  return (
    <div className={indent ? 'pl-6' : ''}>
      <div className="flex items-baseline gap-2 text-[11px] text-muted">
        <span className="font-medium text-ink-2">{author}</span>
        <span>{new Date(comment.createdAt).toLocaleString()}</span>
        {comment.resolvedAt && (
          <span className="bg-positive-soft px-[6px] py-[2px] font-mono text-[10px] uppercase tracking-[0.06em] text-positive-deep">
            resolved
          </span>
        )}
      </div>
      {editing ? (
        <Composer
          initial={comment.body}
          placeholder="Edit comment"
          onCancel={() => setEditing(false)}
          onSubmit={submitEdit}
        />
      ) : (
        <p className="whitespace-pre-wrap text-xs text-ink">{comment.body}</p>
      )}
      {error && <p className="text-[11px] text-energy-deep">{error}</p>}
      {!editing && (
        <div className="mt-1 flex gap-3 text-[11px]">
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              startTx(async () => {
                const r = await onUpdate(comment.id, { resolved: !comment.resolvedAt });
                if (!r.ok) setError(r.error);
              })
            }
            className="text-muted hover:text-ink"
          >
            {comment.resolvedAt ? 'Reopen' : 'Resolve'}
          </button>
          {isAuthor && (
            <>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setEditing(true);
                }}
                className="text-muted hover:text-ink"
              >
                Edit
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  startTx(async () => {
                    const r = await onDelete(comment.id);
                    if (!r.ok) setError(r.error);
                  })
                }
                className="text-energy-deep hover:text-energy"
              >
                Delete
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Composer({
  initial,
  placeholder,
  onCancel,
  onSubmit,
}: {
  initial?: string;
  placeholder: string;
  onCancel: () => void;
  onSubmit: (body: string) => Promise<any>;
}) {
  const [value, setValue] = useState(initial ?? '');
  const [pending, startTx] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    if (value.trim().length === 0) return;
    setError(null);
    startTx(async () => {
      const r = await onSubmit(value.trim());
      if (r.ok) setValue('');
      else setError(r.error ?? 'failed');
    });
  };

  return (
    <div className="space-y-1">
      <textarea
        className="w-full border border-hair bg-paper-2 px-3 py-2 text-[12.5px] text-ink outline-none transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
        rows={2}
        placeholder={placeholder}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        autoFocus
      />
      <div className="flex gap-2">
        <Button variant="primary" onClick={submit} disabled={pending || value.trim().length === 0}>
          Post
        </Button>
        <Button variant="secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        {error && <span className="text-[11px] text-energy-deep">{error}</span>}
      </div>
    </div>
  );
}

function StatusChip({ status }: { status: DiffFile['status'] }) {
  const tone =
    status === 'added'
      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
      : status === 'removed'
        ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
        : status === 'renamed'
          ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
          : 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300';
  return (
    <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${tone}`}>{status}</span>
  );
}
