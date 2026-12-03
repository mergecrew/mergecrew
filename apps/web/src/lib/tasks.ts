import { safeVcsUrl } from './pr-links';

/**
 * Pure helpers for the project Tasks page: browsing / searching the repo
 * tree in the context picker, and describing a task's status in plain words.
 */

export type RepoTreeEntry = { path: string; type: 'file' | 'dir' };

/** The value stored for a picked entry: folders end in `/`. */
export function contextValue(e: RepoTreeEntry): string {
  return e.type === 'dir' ? `${e.path}/` : e.path;
}

export function baseName(path: string): string {
  const p = path.endsWith('/') ? path.slice(0, -1) : path;
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

/** Direct children of `dir` ('' is the repo root): folders first, then by name. */
export function childrenOf(entries: RepoTreeEntry[], dir: string): RepoTreeEntry[] {
  return entries
    .filter((e) => parentOf(e.path) === dir)
    .sort((a, b) =>
      a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1,
    );
}

/**
 * Search paths: every whitespace-separated word must appear in the path
 * (case-insensitive). Name matches rank above folder-only matches, then
 * shorter paths first.
 */
export function searchTree(entries: RepoTreeEntry[], query: string, limit = 50): RepoTreeEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: Array<{ e: RepoTreeEntry; score: number }> = [];
  for (const e of entries) {
    const p = e.path.toLowerCase();
    if (!words.every((w) => p.includes(w))) continue;
    const name = baseName(p);
    const nameHits = words.filter((w) => name.includes(w)).length;
    scored.push({ e, score: nameHits * 1000 - p.length });
  }
  scored.sort((a, b) => b.score - a.score || a.e.path.localeCompare(b.e.path));
  return scored.slice(0, limit).map((s) => s.e);
}

/** Folder path → breadcrumb segments, each with the folder it opens. */
export function crumbs(dir: string): Array<{ label: string; dir: string }> {
  if (!dir) return [];
  const parts = dir.split('/');
  return parts.map((label, i) => ({ label, dir: parts.slice(0, i + 1).join('/') }));
}

export type TaskStatusView = {
  label: string;
  kind: 'low' | 'medium' | 'high' | 'neutral';
  hint: string;
};

/** Plain-words status for a task row, from the task and its run. */
export function taskStatus(status: string, runStatus?: string | null, cancelReason?: string | null): TaskStatusView {
  if (status === 'queued') {
    return { label: 'Queued', kind: 'medium', hint: 'Waiting for the next run to pick it up.' };
  }
  if (status === 'cancelled') {
    if (cancelReason === 'issue_closed') {
      return { label: 'Cancelled', kind: 'neutral', hint: 'The GitHub issue was closed before a run started work on it.' };
    }
    if (cancelReason === 'issue_claimed') {
      return {
        label: 'Cancelled',
        kind: 'neutral',
        hint: 'Someone else took the GitHub issue (it was assigned or marked in progress). It is queued again once they let it go.',
      };
    }
    if (cancelReason === 'issue_not_approved') {
      return {
        label: 'Cancelled',
        kind: 'neutral',
        hint: 'The approval label was removed from the GitHub issue before a run picked it up.',
      };
    }
    return { label: 'Cancelled', kind: 'neutral', hint: 'Withdrawn before a run picked it up.' };
  }
  if (status === 'picked_up') {
    if (runStatus === 'running' || runStatus === 'pending') {
      return { label: 'In progress', kind: 'medium', hint: 'A run is working on it now.' };
    }
    if (runStatus === 'paused_gate') {
      return { label: 'Waiting on you', kind: 'medium', hint: 'The run is waiting for an approval.' };
    }
    if (runStatus === 'paused_rate_limit') {
      return { label: 'Paused', kind: 'medium', hint: 'The run is waiting out a model rate limit.' };
    }
    if (runStatus === 'done') return { label: 'Done', kind: 'low', hint: 'The run finished.' };
    if (runStatus === 'failed') {
      return { label: 'Run failed', kind: 'high', hint: 'The run that took it stopped with an error.' };
    }
    if (runStatus === 'cancelled') {
      return { label: 'Run cancelled', kind: 'neutral', hint: 'The run that took it was cancelled.' };
    }
    return { label: 'Picked up', kind: 'neutral', hint: 'A run took this task.' };
  }
  return { label: status, kind: 'neutral', hint: '' };
}

/** The GitHub issue a task came from, when it has a safe https link. */
export function taskIssueLink(task: {
  issueUrl?: string | null;
  issueNumber?: number | null;
}): { href: string; number: number | null } | null {
  const href = safeVcsUrl(task.issueUrl);
  if (!href) return null;
  const n = task.issueNumber ?? Number(/\/issues\/(\d+)/.exec(href)?.[1]);
  return { href, number: Number.isInteger(n) && n > 0 ? n : null };
}
