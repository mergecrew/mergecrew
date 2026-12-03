import { parseIntentBudgetTag } from './budget-profiles.js';

/**
 * Tasks queued from the UI ("New task" on a project's Tasks page).
 *
 * A task is an `intent_inbox_items` row. The body stays the single text
 * the agents read: the title on the first line, the markdown description
 * after a blank line, and an optional leading `[profile]` tag that picks
 * a budget profile (see budget-profiles.ts). Repo files / folders picked
 * as context are stored separately, on `context_paths`, as paths relative
 * to the repo root; a folder keeps a trailing `/`.
 */

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 20_000;
export const TASK_CONTEXT_MAX_PATHS = 20;
export const TASK_CONTEXT_PATH_MAX = 300;

/** Statuses an intent moves through. */
export const INTENT_STATUS_QUEUED = 'queued';
export const INTENT_STATUS_PICKED_UP = 'picked_up';
export const INTENT_STATUS_CANCELLED = 'cancelled';

const MARKDOWN_RE = /\.(md|mdx|markdown)$/i;

/** True for markdown files (.md, .mdx, .markdown). */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_RE.test(path);
}

/**
 * Normalize one repo path picked as context. Returns null when the path
 * isn't a plain relative path inside the repo: empty, absolute after
 * trimming `./`, containing `..` or `.` segments, control characters,
 * or longer than TASK_CONTEXT_PATH_MAX. A trailing `/` (a folder) is kept.
 */
export function normalizeContextPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  let p = raw.trim();
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '');
  const isDir = p.endsWith('/');
  const segments = p.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  if (segments.some((s) => s === '.' || s === '..')) return null;
  const out = segments.join('/') + (isDir ? '/' : '');
  if (out.length > TASK_CONTEXT_PATH_MAX) return null;
  return out;
}

/**
 * Normalize the context paths sent with a task. Drops duplicates (a
 * file already covered by a picked folder stays: the submitter chose it
 * on purpose). `invalid` lists what was refused so the API can say so.
 */
export function normalizeContextPaths(raw: unknown): { paths: string[]; invalid: string[] } {
  if (raw === undefined || raw === null) return { paths: [], invalid: [] };
  if (!Array.isArray(raw)) return { paths: [], invalid: [String(raw)] };
  const paths: string[] = [];
  const invalid: string[] = [];
  for (const item of raw) {
    const p = normalizeContextPath(item);
    if (!p) {
      invalid.push(typeof item === 'string' ? item : String(item));
      continue;
    }
    if (!paths.includes(p)) paths.push(p);
  }
  return { paths, invalid };
}

/** The intent body for a task: `[profile] title`, blank line, description. */
export function composeTaskBody(opts: {
  title: string;
  description?: string | null;
  budgetProfile?: string | null;
}): string {
  const title = opts.title.trim().replace(/\s+/g, ' ');
  const description = (opts.description ?? '').trim();
  const tag = opts.budgetProfile ? `[${opts.budgetProfile}] ` : '';
  return description ? `${tag}${title}\n\n${description}` : `${tag}${title}`;
}

/**
 * Split an intent body for display: the budget tag (if any), the first
 * line as the title, and the rest as the description. Bodies written as
 * one long paragraph (older intents, Sentry, bug triage) come back with
 * the whole text as the title; callers truncate it.
 */
export function splitTaskBody(body: string): {
  budgetTag: string | null;
  title: string;
  description: string;
} {
  const budgetTag = parseIntentBudgetTag(body);
  const text = budgetTag ? body.replace(/^\s*\[[^\]]*\]\s*/, '') : body.trimStart();
  const nl = text.indexOf('\n');
  if (nl === -1) return { budgetTag, title: text.trim(), description: '' };
  return { budgetTag, title: text.slice(0, nl).trim(), description: text.slice(nl + 1).trim() };
}

/** Caps for the task saved on a run (daily_runs.task_title / task_goal). */
export const RUN_TASK_TITLE_MAX = 200;
export const RUN_TASK_GOAL_MAX = 2000;

const LEADING_TAGS_RE = /^\s*(\[[A-Za-z0-9][A-Za-z0-9_-]*\]\s*)*/;

/**
 * The title and goal saved on a run for the task (intent body) it works
 * on: leading `[budget-profile]` tags and a leading markdown heading
 * marker dropped, the first line as the title, the rest as the goal,
 * each capped. Either is null when empty. Keep in step with the
 * backfill in the `daily_run_task` migration, which applies the same
 * rules in SQL to runs recorded before the columns existed.
 */
export function runTaskFromIntentBody(body: string | null | undefined): {
  title: string | null;
  goal: string | null;
} {
  const text = (body ?? '').replace(LEADING_TAGS_RE, '');
  const nl = text.indexOf('\n');
  const first = (nl === -1 ? text : text.slice(0, nl)).replace(/^#{1,6}\s+/, '').trim();
  const rest = nl === -1 ? '' : text.slice(nl + 1).trim();
  return {
    title: first ? first.slice(0, RUN_TASK_TITLE_MAX) : null,
    goal: rest ? rest.slice(0, RUN_TASK_GOAL_MAX) : null,
  };
}

/** The daily_runs columns for a run working on this intent. */
export function runTaskColumns(intent: { id: string; body: string }): {
  taskTitle: string | null;
  taskGoal: string | null;
  taskIntentId: string;
} {
  const { title, goal } = runTaskFromIntentBody(intent.body);
  return { taskTitle: title, taskGoal: goal, taskIntentId: intent.id };
}
