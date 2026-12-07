/**
 * View logic for a changeset the guardrails blocked: what happened in
 * plain words, which actions apply, and the "raise the limit" numbers.
 * Pure and free of `@/` imports so vitest loads it directly.
 */

export interface DeniedHit {
  path: string;
  glob: string;
}

/** `blockedReason` as the detail endpoint returns it (storage URL stripped). */
export interface BlockedReason {
  kind?: string;
  filesChanged?: number;
  linesChanged?: number;
  maxFilesChanged?: number;
  maxLinesChanged?: number;
  filesOverLimit?: boolean;
  linesOverLimit?: boolean;
  deniedHits?: DeniedHit[];
  /** A patch of the change was kept when it was blocked. */
  patchKept?: boolean;
  /** Secret-scan blocks. */
  kinds?: string[];
}

export interface BlockedPatchFile {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
  deniedGlob: string | null;
  secret: boolean;
}

/** GET …/blocked/patch. */
export interface BlockedPatch {
  kept: boolean;
  missingReason: 'not_kept' | 'unavailable' | null;
  deniedHits: DeniedHit[];
  files: BlockedPatchFile[];
  patch: string;
  truncated: boolean;
  openPrBlockedReason: string | null;
}

export type BlockKind = 'denied_path' | 'size' | 'secret' | 'other';

export interface LimitChange {
  from: number;
  to: number;
}

/** New caps that fit a change: lines up to the next 500, files up to the next 5. */
export interface RaisedLimits {
  maxFilesChanged?: LimitChange;
  maxLinesChanged?: LimitChange;
}

export interface BlockedView {
  kind: BlockKind;
  headline: string;
  /** Plain sentences on why it was blocked. */
  why: string[];
  deniedHits: DeniedHit[];
  patchKept: boolean;
  /** What changing the guardrail involves; null when there is nothing to change. */
  settingsHint: string | null;
  /** Fragment of the project settings page to open. */
  settingsAnchor: string;
}

/** Project settings anchors (see settings/blast-radius-form.tsx). */
export const GUARDRAIL_ANCHORS = {
  section: 'blast-radius',
  limits: 'blast-radius-limits',
  deniedPaths: 'blast-radius-denied-paths',
} as const;

export function guardrailSettingsHref(slug: string, projectSlug: string, anchor: string): string {
  return `/orgs/${encodeURIComponent(slug)}/projects/${encodeURIComponent(projectSlug)}/settings#${anchor}`;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function roundUp(n: number, step: number): number {
  return Math.max(step, Math.ceil(n / step) * step);
}

/**
 * The caps that would let this change through: lines rounded up to the
 * next 500, files to the next 5, never lower than today. `current` is the
 * project's limits now (they may have changed since the block); without
 * it the limits stored with the block are used. Null when the change
 * wasn't over a size cap, or today's limits already fit it.
 */
export function raisedLimits(
  reason: BlockedReason | null | undefined,
  current?: { maxFilesChanged?: number | null; maxLinesChanged?: number | null } | null,
): RaisedLimits | null {
  if (!reason || reason.kind !== 'blast_radius') return null;
  const out: RaisedLimits = {};
  const files = num(reason.filesChanged);
  const maxFiles = num(current?.maxFilesChanged) ?? num(reason.maxFilesChanged);
  if (reason.filesOverLimit && files != null && maxFiles != null) {
    const to = Math.max(maxFiles, roundUp(files, 5));
    if (to > maxFiles) out.maxFilesChanged = { from: maxFiles, to };
  }
  const lines = num(reason.linesChanged);
  const maxLines = num(current?.maxLinesChanged) ?? num(reason.maxLinesChanged);
  if (reason.linesOverLimit && lines != null && maxLines != null) {
    const to = Math.max(maxLines, roundUp(lines, 500));
    if (to > maxLines) out.maxLinesChanged = { from: maxLines, to };
  }
  return out.maxFilesChanged || out.maxLinesChanged ? out : null;
}

export function blockedView(reason: BlockedReason | null | undefined): BlockedView {
  const r = reason ?? {};
  const deniedHits = Array.isArray(r.deniedHits) ? r.deniedHits : [];
  const patchKept = r.patchKept === true;
  if (r.kind === 'outbound_secret') {
    return {
      kind: 'secret',
      headline: 'Blocked: it looked like it contained a password or key',
      why: [
        'Before anything leaves Mergecrew, the change is scanned for credentials. This one matched, so nothing was pushed to GitHub.',
      ],
      deniedHits: [],
      patchKept: false,
      settingsHint: null,
      settingsAnchor: GUARDRAIL_ANCHORS.section,
    };
  }
  if (r.kind === 'blast_radius' && deniedHits.length > 0) {
    return {
      kind: 'denied_path',
      headline: 'Blocked: it changes files agents are not allowed to change',
      why: [
        "This project's deny-list keeps agents away from some files, usually CI, deploy and infrastructure files. The change touched at least one of them, so Mergecrew didn't push it or open a pull request.",
      ],
      deniedHits,
      patchKept,
      settingsHint:
        'To let agents change these files, edit the deny-list in the guardrail settings. Do it on purpose: it protects your CI and deploy files.',
      settingsAnchor: GUARDRAIL_ANCHORS.deniedPaths,
    };
  }
  if (r.kind === 'blast_radius' && (r.filesOverLimit || r.linesOverLimit)) {
    const parts: string[] = [];
    if (r.filesOverLimit) parts.push(`${r.filesChanged} files (the limit is ${r.maxFilesChanged})`);
    if (r.linesOverLimit) parts.push(`${r.linesChanged} lines (the limit is ${r.maxLinesChanged})`);
    return {
      kind: 'size',
      headline: 'Blocked: the change was bigger than the size limit',
      why: [
        `It changed ${parts.join(' and ')}. Back then a change over the limit wasn't pushed. Today it would get a draft pull request that waits for approval.`,
      ],
      deniedHits: [],
      patchKept,
      settingsHint: 'Raise the limit so a change this size fits, then run the task again.',
      settingsAnchor: GUARDRAIL_ANCHORS.limits,
    };
  }
  return {
    kind: 'other',
    headline: 'Blocked by the guardrails',
    why: ["Mergecrew didn't push this change or open a pull request."],
    deniedHits,
    patchKept,
    settingsHint: null,
    settingsAnchor: GUARDRAIL_ANCHORS.section,
  };
}

export type BlockedAction =
  | 'open_pr'
  | 'download_patch'
  | 'run_again'
  | 'dismiss'
  | 'raise_limit'
  | 'open_settings';

/** The kept patch as a `<changeset-id>.patch` file, through the web tier's API proxy. */
export function blockedPatchDownloadHref(slug: string, projectSlug: string, csId: string): string {
  const seg = (s: string) => encodeURIComponent(s);
  return `/api/v1/orgs/${seg(slug)}/projects/${seg(projectSlug)}/changesets/${seg(csId)}/blocked/patch/download`;
}

/**
 * The actions an admin gets on a blocked changeset. Viewers and
 * operators get none: the page explains and says an admin can act.
 * A dismissed (or re-queued) changeset offers nothing more.
 */
export function blockedActions(opts: {
  isAdmin: boolean;
  dismissed: boolean;
  reason: BlockedReason | null | undefined;
  /** The run recorded a task, so it can be queued again. */
  hasTask: boolean;
  /** The patch view, when it was fetched. */
  patch: Pick<BlockedPatch, 'kept' | 'openPrBlockedReason'> | null;
  /** The project's limits now. */
  currentLimits?: { maxFilesChanged?: number | null; maxLinesChanged?: number | null } | null;
}): BlockedAction[] {
  if (!opts.isAdmin || opts.dismissed) return [];
  const view = blockedView(opts.reason);
  const out: BlockedAction[] = [];
  if (view.kind === 'denied_path' && opts.patch?.kept && !opts.patch.openPrBlockedReason)
    out.push('open_pr');
  if (opts.patch?.kept) out.push('download_patch');
  if (view.kind === 'size' && raisedLimits(opts.reason, opts.currentLimits))
    out.push('raise_limit');
  if (opts.hasTask) out.push('run_again');
  out.push('dismiss');
  if (view.kind === 'denied_path' || view.kind === 'size') out.push('open_settings');
  return out;
}

/** Copy shown under each action button. */
export const ACTION_COPY: Record<BlockedAction, { label: string; explain: string }> = {
  download_patch: {
    label: 'Download .patch',
    explain:
      'The kept diff as a file, to look at or apply yourself with git apply. It has not been scanned for secrets.',
  },
  open_pr: {
    label: 'Open the pull request anyway',
    explain:
      "Mergecrew applies the kept diff to the base branch on GitHub (it doesn't run any of it), scans it for secrets, and opens a draft pull request. The pull request waits for approval and is never merged automatically.",
  },
  raise_limit: {
    label: 'Raise the limit to fit this change',
    explain:
      "Changes the project's size limit so a change this big is allowed. It applies to every future run.",
  },
  run_again: {
    label: 'Run the task again',
    explain:
      'Puts the task back in the queue. The next run makes a fresh change on the current code. This changeset is dismissed.',
  },
  dismiss: {
    label: 'Dismiss',
    explain: 'Marks this change as handled. Nothing is pushed and the task is not queued again.',
  },
  open_settings: {
    label: 'Open guardrail settings',
    explain: 'Change the deny-list or size limits for this project.',
  },
};

/** "1000 → 1500 lines", for the raise-the-limit confirmation. */
export function describeLimitChange(l: RaisedLimits): string[] {
  const out: string[] = [];
  if (l.maxFilesChanged) out.push(`Files: ${l.maxFilesChanged.from} → ${l.maxFilesChanged.to}`);
  if (l.maxLinesChanged) out.push(`Lines: ${l.maxLinesChanged.from} → ${l.maxLinesChanged.to}`);
  return out;
}
