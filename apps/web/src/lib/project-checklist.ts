/**
 * The project overview's setup checklist (#874), derived from the
 * project's run readiness so it can't disagree with Run now, the Status
 * tile or the scheduler. Kept free of React and the `@/` alias so it's
 * unit-tested.
 */
import { blockerHref, sentence, type RunBlocker, type RunReadiness } from './run-readiness';

export type ChecklistItemKey = 'runner' | 'llm' | 'repo' | 'dev_target' | 'lifecycle';

export interface ChecklistItem {
  key: ChecklistItemKey | string;
  title: string;
  done: boolean;
  /** Why it isn't done, as a sentence. */
  reason?: string;
  /** Where it's fixed, and the link text. */
  href?: string | null;
  cta?: string;
}

const ITEMS: Array<{ key: ChecklistItemKey; title: string; cta: string }> = [
  { key: 'runner', title: 'Runner connected', cta: 'Connect a runner' },
  { key: 'llm', title: 'LLM provider ready', cta: 'Open Settings → LLM providers' },
  { key: 'repo', title: 'GitHub repository connected', cta: 'Open Project settings → Repository' },
  {
    key: 'dev_target',
    title: 'Dev deploy target added',
    cta: 'Open Project settings → Deploy targets',
  },
  { key: 'lifecycle', title: 'Lifecycle saved', cta: 'Open the Lifecycle page' },
];

/**
 * Areas with their own banner or no fix on this page: a pause (Resume /
 * the org dashboard), the spend limit (its banner) and the demo.
 */
const NOT_CHECKLIST_AREAS = new Set(['pause', 'spend', 'demo']);

export type ProjectChecklist =
  /** Something is missing: list what. */
  | { kind: 'setup'; items: ChecklistItem[]; ready: number }
  /** Everything is set up and runs can start, but none has run yet. */
  | { kind: 'first_run' }
  /** Nothing to show (set up and has run, paused, demo, or unknown). */
  | { kind: 'none' };

export function projectChecklist(
  readiness: RunReadiness | null | undefined,
  opts: { orgSlug: string; projectSlug: string; hasRun: boolean },
): ProjectChecklist {
  if (!readiness || readiness.status === 'demo') return { kind: 'none' };
  const blocking = (area: string): RunBlocker | undefined =>
    readiness.blockers.find((b) => b.area === area);
  const items: ChecklistItem[] = ITEMS.map(({ key, title, cta }) => {
    const b = blocking(key);
    return b
      ? {
          key,
          title,
          done: false,
          reason: `${sentence(b.message)}.`,
          href: blockerHref(b.code, opts.orgSlug, opts.projectSlug),
          cta,
        }
      : { key, title, done: true };
  });
  // Anything else that stops runs and is fixed elsewhere gets its own row.
  for (const b of readiness.blockers) {
    if (NOT_CHECKLIST_AREAS.has(b.area) || ITEMS.some((i) => i.key === b.area)) continue;
    items.push({
      key: b.code,
      title: sentence(b.message),
      done: false,
      href: blockerHref(b.code, opts.orgSlug, opts.projectSlug),
      cta: 'Fix it',
    });
  }
  const ready = items.filter((i) => i.done).length;
  if (ready < items.length) return { kind: 'setup', items, ready };
  if (readiness.runnable && !opts.hasRun) return { kind: 'first_run' };
  return { kind: 'none' };
}
