'use client';

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, ImageIcon } from 'lucide-react';
import { clsx } from 'clsx';

/**
 * Agent output (plans, reviews, notes) rendered as GitHub-flavoured
 * Markdown, with a Formatted | Markdown toggle and a copy button.
 *
 * Agent output is untrusted, so:
 * - raw HTML is never parsed (react-markdown shows it as text; no rehype-raw);
 * - URLs go through react-markdown's default sanitiser, so `javascript:`
 *   and friends become empty and render as plain text;
 * - only absolute http(s)/mailto links are clickable, in a new tab with
 *   `rel="noopener noreferrer nofollow"`; relative links stay text;
 * - images render as links, so the page never loads a remote image.
 */

export type MarkdownMode = 'formatted' | 'source';

const DEFAULT_STORAGE_KEY = 'mc:markdown-view';

/* ─────────────── remembered choice ─────────────── */

// The choice lives in localStorage when it's available, and in memory
// for the session when it isn't (private mode, blocked storage), so the
// toggle always works. Every viewer sharing a key follows the same choice.
const memory = new Map<string, MarkdownMode>();
const listeners = new Set<() => void>();

function asMode(v: unknown): MarkdownMode | null {
  return v === 'formatted' || v === 'source' ? v : null;
}

function readMode(key: string): MarkdownMode {
  const inMemory = memory.get(key);
  if (inMemory) return inMemory;
  try {
    return asMode(window.localStorage.getItem(key)) ?? 'formatted';
  } catch {
    return 'formatted';
  }
}

function writeMode(key: string, mode: MarkdownMode) {
  memory.set(key, mode);
  try {
    window.localStorage.setItem(key, mode);
  } catch {
    // Storage unavailable: the in-memory choice still holds for this page.
  }
  listeners.forEach((l) => l());
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => {
    if (!e.key) return;
    const mode = asMode(e.newValue);
    if (mode) memory.set(e.key, mode);
    else memory.delete(e.key);
    onChange();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

function useMarkdownMode(key: string): [MarkdownMode, (m: MarkdownMode) => void] {
  const mode = useSyncExternalStore(
    subscribe,
    () => readMode(key),
    // The server (and the first client render) always shows Formatted.
    () => 'formatted' as const,
  );
  return [mode, (m) => writeMode(key, m)];
}

/* ─────────────── the viewer ─────────────── */

export function MarkdownView({
  text,
  title,
  storageKey = DEFAULT_STORAGE_KEY,
  className,
  bodyClassName = 'max-h-112',
}: {
  text: string;
  /** Left side of the header row; defaults to the line count. */
  title?: ReactNode;
  /** localStorage key that remembers Formatted vs Markdown. */
  storageKey?: string;
  className?: string;
  /** Classes for the scrolling body, e.g. its max height. */
  bodyClassName?: string;
}) {
  const [mode, setMode] = useMarkdownMode(storageKey);
  const lines = text.split('\n').length;
  return (
    <div className={clsx('min-w-0 border border-hair-2 bg-paper', className)}>
      <div className="flex min-h-[34px] items-center gap-2 border-b border-hair-2 py-1 pl-3 pr-1.5">
        <span className="min-w-0 truncate font-mono text-[10.5px] uppercase tracking-widest text-muted">
          {title ?? `${lines} ${lines === 1 ? 'line' : 'lines'}`}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <ViewToggle mode={mode} onChange={setMode} />
          <CopyButton text={text} />
        </div>
      </div>
      <div className={clsx('min-w-0 overflow-auto', bodyClassName)}>
        {mode === 'formatted' ? (
          <MarkdownFormatted text={text} className="px-3 py-3 sm:px-4" />
        ) : (
          <pre className="m-0 whitespace-pre-wrap wrap-break-word p-3 font-sans text-[13px] leading-relaxed text-ink">
            {text}
          </pre>
        )}
      </div>
    </div>
  );
}

const MODES: { id: MarkdownMode; label: string }[] = [
  { id: 'formatted', label: 'Formatted' },
  { id: 'source', label: 'Markdown' },
];

function ViewToggle({
  mode,
  onChange,
}: {
  mode: MarkdownMode;
  onChange: (m: MarkdownMode) => void;
}) {
  return (
    <div role="group" aria-label="Show as" className="inline-flex border border-hair bg-bg p-[2px]">
      {MODES.map((m) => {
        const active = m.id === mode;
        return (
          <button
            key={m.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(m.id)}
            className={clsx(
              'px-2 py-[3px] font-mono text-[10.5px] uppercase leading-[1.4] tracking-[0.06em] transition-colors',
              'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
              active ? 'bg-ink text-paper' : 'text-muted hover:text-ink',
            )}
          >
            {m.label}
          </button>
        );
      })}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const t = setTimeout(() => setState('idle'), 1800);
    return () => clearTimeout(t);
  }, [state]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  return (
    <>
      <button
        type="button"
        onClick={copy}
        title="Copy Markdown source"
        aria-label="Copy Markdown source"
        className={clsx(
          'inline-flex h-[26px] w-[26px] items-center justify-center text-muted transition-colors hover:text-ink',
          'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
          state === 'copied' && 'text-positive-deep hover:text-positive-deep',
        )}
      >
        {state === 'copied' ? (
          <Check className="h-3.5 w-3.5" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )}
      </button>
      <span role="status" className="sr-only">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : ''}
      </span>
    </>
  );
}

/* ─────────────── formatted Markdown ─────────────── */

const EXTERNAL = /^(https?:|mailto:)/i;

/** Sanitised URL (react-markdown's default) that's safe to link to from here. */
function linkable(href: string | undefined): 'external' | 'anchor' | null {
  if (!href) return null;
  if (href.startsWith('#')) return 'anchor';
  return EXTERNAL.test(href) ? 'external' : null;
}

const LINK = 'text-accent underline decoration-dotted underline-offset-2 hover:text-accent-deep';

const HEADING: Record<number, string> = {
  1: 'text-[16px] font-semibold tracking-[-0.015em]',
  2: 'text-[15px] font-semibold tracking-[-0.01em]',
  3: 'text-[14px] font-semibold',
  4: 'text-[13.5px] font-semibold',
  5: 'font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted',
  6: 'font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted',
};

// Markdown headings sit inside a step card (h3) and its result block (h4),
// so they render one level below that to keep the page outline intact.
function heading(level: number): Components['h1'] {
  const Tag = level <= 1 ? 'h5' : 'h6';
  return function MdHeading({ children, id }) {
    return (
      <Tag id={id} className={clsx('mb-2 mt-5 text-ink first:mt-0', HEADING[level])}>
        {children}
      </Tag>
    );
  };
}

const COMPONENTS: Components = {
  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
  h4: heading(4),
  h5: heading(5),
  h6: heading(6),
  p: ({ children }) => <p className="my-2.5 first:mt-0 last:mb-0">{children}</p>,
  a: ({ href, children }) => {
    const kind = linkable(href);
    if (kind === 'external') {
      return (
        <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={LINK}>
          {children}
        </a>
      );
    }
    if (kind === 'anchor') {
      return (
        <a href={href} className={LINK}>
          {children}
        </a>
      );
    }
    return <span className="text-ink">{children}</span>;
  },
  img: ({ src, alt }) => {
    const label = alt?.trim() || 'Image';
    const href = typeof src === 'string' ? src : undefined;
    const body = (
      <>
        <ImageIcon className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" aria-hidden />
        {label}
      </>
    );
    return linkable(href) === 'external' ? (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={LINK}>
        {body}
        <span className="sr-only">(image, opens in a new tab)</span>
      </a>
    ) : (
      <span className="text-muted">{body}</span>
    );
  },
  ul: ({ className, children }) => (
    <ul
      className={clsx(
        'my-2.5 space-y-1 first:mt-0 last:mb-0 [&_ol]:my-1 [&_ul]:my-1',
        className?.includes('contains-task-list') ? 'list-none pl-1' : 'list-disc pl-5',
      )}
    >
      {children}
    </ul>
  ),
  ol: ({ children, start }) => (
    <ol
      start={start}
      className="my-2.5 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0 [&_ol]:my-1 [&_ul]:my-1"
    >
      {children}
    </ol>
  ),
  li: ({ className, children }) => (
    <li
      className={clsx(
        'pl-0.5 marker:text-muted',
        className?.includes('task-list-item') && 'list-none',
      )}
    >
      {children}
    </li>
  ),
  // Task-list boxes: the real (disabled) checkbox stays for assistive tech,
  // the visible box uses the app's tokens instead of the greyed-out native one.
  input: ({ type, checked }) =>
    type === 'checkbox' ? (
      <>
        <input type="checkbox" checked={!!checked} disabled readOnly className="sr-only" />
        <span
          aria-hidden
          className={clsx(
            'mr-2 inline-flex h-3.5 w-3.5 items-center justify-center border align-[-2px]',
            checked ? 'border-accent bg-accent text-paper' : 'border-hair-strong bg-paper-2',
          )}
        >
          {checked && <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
      </>
    ) : null,
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-hair-strong pl-3 text-ink-3 first:mt-0 last:mb-0">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-0 border-t border-hair-2" />,
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto border border-hair-2 bg-bg p-3 font-mono text-[12px] leading-[1.55] text-ink first:mt-0 last:mb-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[1em]">
      {children}
    </pre>
  ),
  code: ({ className, children }) => (
    <code
      className={clsx(
        'wrap-break-word bg-bg px-1 py-px font-mono text-[0.9em] text-ink',
        className,
      )}
    >
      {/* Fenced blocks end in a newline; drop it so the box has even padding. */}
      {typeof children === 'string' ? children.replace(/\n$/, '') : children}
    </code>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto first:mt-0 last:mb-0">
      <table className="border-collapse text-[12.5px] leading-snug">{children}</table>
    </div>
  ),
  th: ({ children, style }) => (
    <th
      style={style}
      className="border border-hair-2 bg-bg px-2.5 py-1.5 text-left font-semibold text-ink"
    >
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="border border-hair-2 px-2.5 py-1.5 align-top">
      {children}
    </td>
  ),
  strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
  del: ({ children }) => <del className="text-muted">{children}</del>,
};

/** The Markdown itself, without the header row. Safe for untrusted text. */
export function MarkdownFormatted({ text, className }: { text: string; className?: string }) {
  return (
    <div
      className={clsx('min-w-0 wrap-break-word text-[13.5px] leading-[1.6] text-ink-2', className)}
    >
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={COMPONENTS}
        urlTransform={defaultUrlTransform}
      >
        {text}
      </Markdown>
    </div>
  );
}
