/**
 * View helpers for the changeset list and detail pages: status labels in
 * plain words, money and diff-size formatting, safe GitHub file links and
 * a tiny markdown reader for plans and reports. Kept free of `@/`
 * imports so vitest can load it directly.
 */
import { createHash } from 'node:crypto';
import { safeVcsUrl } from './pr-links';

export type DisplayStatus =
  | 'merged'
  | 'shipped'
  | 'closed'
  | 'ci_failing'
  | 'changes_requested'
  | 'in_review'
  | 'open'
  | 'rolled_back'
  | 'dropped'
  | 'blocked'
  | 'deferred'
  | 'tests_failed'
  | 'dry_run'
  | 'in_progress';

export type StatusTone = 'positive' | 'accent' | 'review' | 'danger' | 'muted' | 'ink';

export interface StatusView {
  key: DisplayStatus;
  label: string;
  tone: StatusTone;
  /** One sentence for someone who doesn't know mergecrew's states. */
  explain: string;
}

const VIEWS: Record<DisplayStatus, Omit<StatusView, 'key'>> = {
  merged: { label: 'Merged', tone: 'positive', explain: 'The pull request was merged.' },
  shipped: { label: 'Shipped', tone: 'positive', explain: 'Merged and promoted to production.' },
  closed: { label: 'Closed', tone: 'ink', explain: 'The pull request was closed without merging.' },
  ci_failing: { label: 'CI failing', tone: 'danger', explain: 'The pull request is open and its CI checks are failing.' },
  changes_requested: {
    label: 'Changes requested',
    tone: 'review',
    explain: 'The reviewer agent asked for changes that were not made yet.',
  },
  in_review: { label: 'In review', tone: 'review', explain: 'The pull request is open and waiting on review.' },
  open: { label: 'Open', tone: 'accent', explain: 'The reviewer agent approved it. It is waiting for a person to merge.' },
  rolled_back: { label: 'Rolled back', tone: 'ink', explain: 'A revert pull request undid this change.' },
  dropped: { label: 'Dropped', tone: 'muted', explain: 'Dropped from promotion; a revert pull request was opened.' },
  blocked: {
    label: 'Blocked',
    tone: 'danger',
    explain: 'The change was bigger or touched more sensitive files than the guardrails allow, so no pull request was opened.',
  },
  deferred: { label: 'Deferred', tone: 'muted', explain: 'Someone chose to deal with this later.' },
  tests_failed: { label: 'Tests failed', tone: 'danger', explain: 'Tests failed before a pull request was opened.' },
  dry_run: { label: 'Dry run', tone: 'muted', explain: 'Made in dry-run mode, so nothing was pushed to GitHub.' },
  in_progress: { label: 'In progress', tone: 'muted', explain: 'The agents are still working on this change.' },
};

/** Before the API computed `displayStatus`, rows only had the stored status. */
function legacyStatus(status: string | undefined, hasPr: boolean): DisplayStatus {
  switch (status) {
    case 'promoted':
      return 'shipped';
    case 'rolled_back':
      return 'rolled_back';
    case 'blocked':
      return 'blocked';
    case 'deferred':
      return 'deferred';
    case 'tests_failed':
      return 'tests_failed';
    case 'pr_open':
    case 'dev_deployed':
      return 'in_review';
    default:
      return hasPr ? 'in_review' : 'in_progress';
  }
}

export function statusView(row: { displayStatus?: string | null; status?: string; prNumber?: number | null }): StatusView {
  const key = (row.displayStatus && row.displayStatus in VIEWS
    ? row.displayStatus
    : legacyStatus(row.status, row.prNumber != null)) as DisplayStatus;
  // A blocked change someone dismissed (or queued again) never had a PR to revert.
  if (key === 'dropped' && row.status === 'blocked') {
    return {
      key,
      label: 'Dismissed',
      tone: 'muted',
      explain: 'The guardrails blocked this change and someone dismissed it. Nothing was pushed.',
    };
  }
  return { key, ...VIEWS[key] };
}

/** Changesets "open" on the project overview: anything still in review. */
export const OPEN_CHANGESET_STATUSES: DisplayStatus[] = [
  'open',
  'in_review',
  'ci_failing',
  'changes_requested',
];

/**
 * How many changesets have one of `keys` as display status: from the list
 * endpoint's `counts` (over every match, not just the page) when it sends
 * them, else from the rows at hand.
 */
export function countChangesets(
  res: { counts?: Partial<Record<DisplayStatus, number>> } | null | undefined,
  items: Parameters<typeof statusView>[0][],
  keys: DisplayStatus[],
): number {
  if (res?.counts) return keys.reduce((n, k) => n + (res.counts?.[k] ?? 0), 0);
  return items.filter((c) => keys.includes(statusView(c).key)).length;
}

export const STATUS_TONE_CLASSES: Record<StatusTone, string> = {
  positive: 'bg-positive-soft text-positive-deep border border-positive',
  accent: 'bg-accent-soft text-accent-deep border border-accent',
  review: 'bg-energy-soft text-energy-deep border border-energy',
  danger: 'bg-energy text-white border border-energy',
  muted: 'bg-bg text-ink-2 border border-hair-strong',
  ink: 'bg-ink text-paper border border-ink',
};

/** "$3.44", "<$0.01", or null for nothing spent. */
export function formatUsd(v: unknown): string | null {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Link to one file in the PR's "Files changed" tab. GitHub anchors each
 * file as `#diff-<sha256(path)>`. Null when the PR URL isn't safe.
 */
export function prFileUrl(prUrl: unknown, path: string): string | null {
  const href = safeVcsUrl(prUrl);
  if (!href || !/\/pull\/\d+\/?$/.test(new URL(href).pathname)) return null;
  const base = href.replace(/\/+$/, '');
  return `${base}/files#diff-${createHash('sha256').update(path).digest('hex')}`;
}

// ─── markdown-lite ──────────────────────────────────────────────────────

export type MdInline = { kind: 'text' | 'code' | 'strong'; text: string };
export type MdBlock =
  | { kind: 'heading'; level: number; inline: MdInline[] }
  | { kind: 'paragraph'; inline: MdInline[] }
  | { kind: 'item'; depth: number; ordered: boolean; inline: MdInline[] }
  | { kind: 'code'; text: string };

/** `code` and **bold**; links collapse to their text. Everything else is text. */
export function parseInline(s: string): MdInline[] {
  const out: MdInline[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\([^)]*\)/g;
  let last = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push({ kind: 'text', text: s.slice(last, m.index) });
    if (m[1] != null) out.push({ kind: 'code', text: m[1] });
    else if (m[2] != null) out.push({ kind: 'strong', text: m[2] });
    else out.push({ kind: 'text', text: m[3]! });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ kind: 'text', text: s.slice(last) });
  return out;
}

/**
 * Enough markdown to read an agent's plan or report: headings, bullets
 * (with nesting), fenced code and paragraphs. Rendered as React text,
 * never as HTML.
 */
export function parseMarkdownLite(md: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: 'paragraph', inline: parseInline(para.join(' ')) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]!); i++) code.push(lines[i]!);
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    const h = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: 'heading', level: h[1]!.length, inline: parseInline(h[2]!.trim()) });
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      flush();
      blocks.push({
        kind: 'item',
        depth: Math.min(3, Math.floor(li[1]!.replace(/\t/g, '  ').length / 2)),
        ordered: /\d/.test(li[2]!),
        inline: parseInline(li[3]!),
      });
      continue;
    }
    if (line.trim() === '' || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      continue;
    }
    // A continuation line of a list item joins that item.
    const prev = blocks[blocks.length - 1];
    if (para.length === 0 && prev?.kind === 'item' && /^\s+\S/.test(line)) {
      prev.inline.push({ kind: 'text', text: ' ' }, ...parseInline(line.trim()));
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return blocks;
}
