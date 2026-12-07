/**
 * How an approval request reads in the UI: the inbox and the project
 * page's "Awaiting your decision" rows share these. Kept free of `@/`
 * imports so vitest can load it directly.
 */

import { prLinkFor, type PrLink } from './pr-links';

export type ApprovalSeverity = 'high' | 'med' | 'low';

/** The fields of an approval request (`/inbox`, `/approvals`) these helpers read. */
export interface ApprovalLike {
  id: string;
  reason: string;
  details?: Record<string, unknown> | null;
  changeset?: { title?: string | null; prUrl?: string | null; prNumber?: number | null } | null;
}

export function severityFromReason(reason: string): ApprovalSeverity {
  if (reason === 'risk_score_high' || reason === 'blast_radius') return 'high';
  if (reason === 'review_required' || reason === 'unfinished') return 'med';
  return 'low';
}

export function severityGlyph(reason: string): string {
  if (reason === 'risk_score_high') return 'R';
  if (reason === 'blast_radius') return 'B';
  if (reason === 'review_required') return 'V';
  if (reason === 'unfinished') return 'U';
  return reason.slice(0, 1).toUpperCase();
}

/** Run-time gates (`GateReason` in @mergecrew/domain) and what to call them. */
const GATE_NAMES: Record<string, string> = {
  production_promote: 'production promote',
  sensitive_path: 'sensitive path',
  auth_path: 'auth path',
  billing_path: 'billing path',
  migration: 'database migration',
  major_dep_bump: 'major dependency bump',
  budget_exhausted: 'budget exhausted',
  manual_intervention: 'manual intervention',
};

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** 52 → "52", 52.25 → "52.3", 1205 → "1,205". */
function fmt(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function humanize(reason: string): string {
  const s = reason.replace(/[_-]+/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Approval';
}

/**
 * One line that says why the approval was asked for, e.g.
 * "Risk score 52 over 50", "Change over the size limit: 1,205 lines
 * (limit 1,000)", "Gate: sensitive path".
 */
export function approvalLabel(reason: string, details?: Record<string, unknown> | null): string {
  const d = details ?? {};
  if (reason === 'risk_score_high') {
    const score = num(d.score);
    const threshold = num(d.threshold);
    if (score == null) return 'Risk score over the limit';
    return threshold == null
      ? `Risk score ${fmt(score)}`
      : `Risk score ${fmt(score)} over ${fmt(threshold)}`;
  }
  if (reason === 'blast_radius') {
    const parts: string[] = [];
    const lines = num(d.linesChanged);
    const maxLines = num(d.maxLinesChanged);
    const files = num(d.filesChanged);
    const maxFiles = num(d.maxFilesChanged);
    if (lines != null && maxLines != null && lines > maxLines) {
      parts.push(`${fmt(lines)} lines (limit ${fmt(maxLines)})`);
    }
    if (files != null && maxFiles != null && files > maxFiles) {
      parts.push(`${fmt(files)} files (limit ${fmt(maxFiles)})`);
    }
    return parts.length > 0
      ? `Change over the size limit: ${parts.join(', ')}`
      : 'Change over the size limit';
  }
  if (reason === 'review_required') return 'Review required';
  if (reason === 'unfinished') {
    // A code-writing step ran out of turns; its draft PR holds the work so far.
    const saves = num(d.saves);
    return saves != null && saves > 1
      ? `Unfinished work: ran out of turns in ${fmt(saves)} runs`
      : 'Unfinished work: ran out of turns';
  }
  const gate = GATE_NAMES[reason];
  if (gate) return `Gate: ${gate}`;
  return humanize(reason);
}

/** The approval's pull request: the changeset's, else the one recorded in the details. */
export function approvalPrLink(a: ApprovalLike): PrLink | null {
  const d = a.details ?? {};
  return (
    prLinkFor(a.changeset?.prUrl, a.changeset?.prNumber) ??
    prLinkFor(d.prUrl, typeof d.prNumber === 'number' ? d.prNumber : null)
  );
}

/** The inbox element id of an approval, so other pages can link straight to it. */
export function approvalAnchorId(id: string): string {
  return `approval-${id}`;
}

export function approvalInboxHref(orgSlug: string, id: string): string {
  return `/orgs/${orgSlug}/inbox#${approvalAnchorId(id)}`;
}
