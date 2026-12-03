/**
 * Plain-language summaries of an agent step's tool calls.
 *
 * Each summarizer owns one or more skills and turns the calls it owns
 * into one line of the story ("Read 12 files in src/cart/", "Edited
 * src/cart/total.ts (+40 −3)"). Calls are grouped by the summarizer's
 * `group` key, so repeated reads become one line and every commit gets
 * its own. Skills without a summarizer fall back to `genericSummarizer`.
 *
 * To support a new skill, add an entry to `SUMMARIZERS`: match its name,
 * pick a group key and write `summarize`. Inputs and outputs are
 * untrusted JSON, so read them through the `field` helpers.
 */
import type { StoryToolCall } from './types';
import {
  commonDir,
  hostOf,
  lineCount,
  lineDelta,
  listSome,
  parentDir,
  plural,
  quote,
  safeHttpUrl,
  truncate,
} from './text';

export type ActivityKind =
  | 'read'
  | 'search'
  | 'list'
  | 'edit'
  | 'commit'
  | 'web-search'
  | 'web-fetch'
  | 'tracker'
  | 'build'
  | 'other';

/** One row inside an activity line's details (a file, a query, a URL). */
export interface ActivityItem {
  text: string;
  note?: string;
  href?: string;
  failed?: boolean;
}

export interface ActivityLine {
  key: string;
  kind: ActivityKind;
  /** The sentence the story shows, e.g. "Read 12 files in src/cart/". */
  text: string;
  /** Short trailing context, e.g. a commit sha. */
  note?: string;
  href?: string;
  /** Tool calls folded into this line. */
  calls: number;
  /** How many of them failed. */
  failed: number;
  /** Distinct error messages from the failed calls (up to 3). */
  errors: string[];
  /** Expandable detail rows. */
  items: ActivityItem[];
}

export interface Summary {
  text: string;
  note?: string;
  href?: string;
  items?: ActivityItem[];
}

export interface SkillSummarizer {
  /** Which skills this summarizer handles. */
  match: (skillName: string) => boolean;
  kind: ActivityKind;
  /** Calls with the same key fold into one line. */
  group: (call: StoryToolCall) => string;
  summarize: (calls: StoryToolCall[]) => Summary;
}

/* ─────────────── reading tool-call JSON ─────────────── */

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** The call's input as an object. */
export function inputOf(call: StoryToolCall): Record<string, unknown> {
  return obj(call.input);
}

/** The skill's own result (`output.output`), or `output` itself for older rows. */
export function resultOf(call: StoryToolCall): Record<string, unknown> {
  const o = obj(call.output);
  return 'output' in o ? obj(o.output) : o;
}

/** The one-line brief the skill returned, if any. */
export function briefOf(call: StoryToolCall): string | null {
  return str(obj(call.output).brief);
}

/** The error message of a failed call, made a little friendlier. */
export function errorOf(call: StoryToolCall): string | null {
  const o = obj(call.output);
  const raw = str(o.error) ?? str(o.message) ?? (call.isError ? 'failed' : null);
  if (!raw) return null;
  // "repo.edit_file: old_string not found…" → "old_string not found…"
  return truncate(raw.replace(/^[a-z_]+(?:\.[a-z_]+)+:\s*/i, ''), 200);
}

function failed(call: StoryToolCall): boolean {
  return call.isError || str(obj(call.output).error) !== null;
}

function pathOf(call: StoryToolCall): string | null {
  const p = str(inputOf(call).path);
  return p ? p.replace(/^\.\//, '') : null;
}

/** Unique values in first-seen order with how often each appeared. */
function tally<T>(values: T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

/* ─────────────── summarizers ─────────────── */

const readFiles: SkillSummarizer = {
  match: (s) => s === 'repo.read_file',
  kind: 'read',
  group: () => 'read',
  summarize(calls) {
    const ok = calls.filter((c) => !failed(c));
    const counts = tally(ok.map(pathOf).filter((p): p is string => p !== null));
    const paths = [...counts.keys()];
    const items: ActivityItem[] = paths.map((p) => ({
      text: p,
      note: counts.get(p)! > 1 ? `${counts.get(p)} reads` : undefined,
    }));
    for (const c of calls.filter(failed)) {
      items.push({ text: pathOf(c) ?? 'a file', note: "couldn't read it", failed: true });
    }
    if (paths.length === 0) return { text: `Tried to read ${plural(calls.length, 'file')}`, items };
    if (paths.length === 1) return { text: `Read ${paths[0]}`, items };
    const dir = commonDir(paths);
    if (dir) return { text: `Read ${paths.length} files in ${dir}`, items };
    return { text: `Read ${paths.length} files${foldersPhrase(paths)}`, items };
  },
};

/** ", mostly in src/cart/ and docs/" — the two folders holding most of `paths`. */
function foldersPhrase(paths: string[]): string {
  const byDir = [...tally(paths.map((p) => parentDir(p) || 'the project root')).entries()].sort(
    (a, b) => b[1] - a[1],
  );
  if (byDir.length === 0) return '';
  const top = byDir.slice(0, 2).map(([d]) => d);
  return byDir.length <= 2 ? ` in ${top.join(' and ')}` : `, mostly in ${top.join(' and ')}`;
}

const changeFiles: SkillSummarizer = {
  match: (s) => s === 'repo.edit_file' || s === 'repo.write_file',
  kind: 'edit',
  group: () => 'change',
  summarize(calls) {
    const files = new Map<
      string,
      { added: number; removed: number; edits: number; wrote: boolean }
    >();
    let anyEdit = false;
    for (const c of calls) {
      if (failed(c)) continue;
      const path = pathOf(c) ?? 'a file';
      const f = files.get(path) ?? { added: 0, removed: 0, edits: 0, wrote: false };
      const input = inputOf(c);
      if (c.skillName === 'repo.write_file') {
        f.wrote = true;
        f.added += lineCount(str(input.content) ?? '');
      } else {
        anyEdit = true;
        const d = lineDelta(String(input.old_string ?? ''), String(input.new_string ?? ''));
        const times = input.replace_all === true ? (num(resultOf(c).replacements) ?? 1) : 1;
        f.added += d.added * times;
        f.removed += d.removed * times;
        f.edits++;
      }
      files.set(path, f);
    }
    const items: ActivityItem[] = [...files.entries()].map(([path, f]) => ({
      text: path,
      note: [
        delta(f.added, f.removed),
        f.wrote ? 'wrote the whole file' : null,
        f.edits > 1 ? `${f.edits} edits` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    }));
    for (const c of calls.filter(failed)) {
      items.push({ text: pathOf(c) ?? 'a file', note: 'edit failed', failed: true });
    }
    const verb = anyEdit ? 'Edited' : 'Wrote';
    if (files.size === 0)
      return { text: `Tried to change ${plural(new Set(calls.map(pathOf)).size, 'file')}`, items };
    let added = 0;
    let removed = 0;
    for (const f of files.values()) {
      added += f.added;
      removed += f.removed;
    }
    const total = ` (${delta(added, removed)})`;
    if (files.size === 1) return { text: `${verb} ${[...files.keys()][0]}${total}`, items };
    const dir = commonDir([...files.keys()]);
    return { text: `${verb} ${files.size} files${dir ? ` in ${dir}` : ''}${total}`, items };
  },
};

function delta(added: number, removed: number): string {
  return `+${added} −${removed}`;
}

const searchCode: SkillSummarizer = {
  match: (s) => s === 'repo.search',
  kind: 'search',
  group: () => 'search',
  summarize(calls) {
    const queries = [
      ...tally(calls.map((c) => str(inputOf(c).query) ?? '').filter(Boolean)).keys(),
    ];
    const items: ActivityItem[] = calls.map((c) => {
      const hits = resultOf(c).matches;
      return {
        text: quote(str(inputOf(c).query) ?? '', 80),
        note: failed(c)
          ? 'search failed'
          : Array.isArray(hits)
            ? plural(hits.length, 'hit')
            : undefined,
        failed: failed(c),
      };
    });
    if (calls.length === 1) {
      const hits = resultOf(calls[0]!).matches;
      return {
        text: `Searched the code for ${quote(queries[0] ?? '')}`,
        note: Array.isArray(hits) ? plural(hits.length, 'hit') : undefined,
        items,
      };
    }
    return {
      text: `Searched the code ${calls.length} times (${listSome(queries.map((q) => quote(q, 32)))})`,
      items,
    };
  },
};

const listPaths: SkillSummarizer = {
  match: (s) => s === 'repo.list_paths',
  kind: 'list',
  group: () => 'list',
  summarize(calls) {
    const dirName = (c: StoryToolCall) => {
      const d = str(inputOf(c).dir)
        ?.replace(/^\.\/?/, '')
        .replace(/\/$/, '');
      return d ? `${d}/` : 'the project root';
    };
    const dirs = [...tally(calls.map(dirName)).keys()];
    const items: ActivityItem[] = calls.map((c) => {
      const paths = resultOf(c).paths;
      return {
        text: dirName(c),
        note: failed(c)
          ? "couldn't list it"
          : Array.isArray(paths)
            ? plural(paths.length, 'path')
            : undefined,
        failed: failed(c),
      };
    });
    if (dirs.length === 1) {
      const paths = resultOf(calls[0]!).paths;
      const n =
        calls.length === 1 && Array.isArray(paths) ? ` (${plural(paths.length, 'path')})` : '';
      return { text: `Listed the files in ${dirs[0]}${n}`, items };
    }
    return { text: `Looked through ${dirs.length} folders (${listSome(dirs)})`, items };
  },
};

const commit: SkillSummarizer = {
  match: (s) => s === 'repo.git.commit',
  kind: 'commit',
  // Every commit is a milestone, so each gets its own line.
  group: (c) => `commit:${c.id}`,
  summarize([c]) {
    const call = c!;
    const res = resultOf(call);
    const input = inputOf(call);
    const composed = str(input.type)
      ? `${input.type}${str(input.scope) ? `(${input.scope})` : ''}: ${str(input.message) ?? ''}`
      : (str(input.message) ?? 'changes');
    const message = str(res.message) ?? composed;
    const sha = str(res.sha);
    if (failed(call)) return { text: `Tried to commit ${quote(message, 72)}` };
    return { text: `Committed ${quote(message, 72)}`, note: sha ? sha.slice(0, 7) : undefined };
  },
};

const webSearch: SkillSummarizer = {
  match: (s) => s === 'web.search' || s === 'web_search',
  kind: 'web-search',
  group: () => 'web-search',
  summarize(calls) {
    const queryOf = (c: StoryToolCall) => {
      const i = inputOf(c);
      return (
        str(i.query) ?? str(i.q) ?? (Array.isArray(i.queries) ? str(i.queries[0]) : null) ?? ''
      );
    };
    const queries = [...tally(calls.map(queryOf).filter(Boolean)).keys()];
    // Anthropic's server-side search records `resultCount` and the
    // result `results` ({url, title}); older rows have neither.
    const countOf = (c: StoryToolCall) => num(resultOf(c).resultCount);
    const items: ActivityItem[] = calls.map((c) => {
      const n = countOf(c);
      return {
        text: quote(queryOf(c) || 'a search', 80),
        note: failed(c)
          ? errorOf(c)?.replace(/_/g, ' ')
          : n !== null
            ? plural(n, 'result')
            : undefined,
        failed: failed(c),
      };
    });
    if (calls.length === 1) {
      const n = countOf(calls[0]!);
      return {
        text: `Searched the web for ${quote(queries[0] ?? '')}`,
        note: !failed(calls[0]!) && n !== null ? plural(n, 'result') : undefined,
        items,
      };
    }
    return {
      text: `Searched the web ${calls.length} times (${listSome(
        queries.map((q) => quote(q, 40)),
        1,
      )})`,
      items,
    };
  },
};

const fetchUrl: SkillSummarizer = {
  // `web.fetch` is Anthropic's server-side web fetch, recorded by the agent loop.
  match: (s) => s === 'web.fetch_url' || s === 'web.fetch' || s === 'web_fetch',
  kind: 'web-fetch',
  group: () => 'web-fetch',
  summarize(calls) {
    const urlOf = (c: StoryToolCall) => str(inputOf(c).url) ?? '';
    const items: ActivityItem[] = calls.map((c) => {
      const status = num(resultOf(c).status);
      const bad = failed(c) || (status !== null && status >= 400);
      return {
        text: truncate(urlOf(c).replace(/^https?:\/\/(www\.)?/, ''), 90),
        href: safeHttpUrl(urlOf(c)) ?? undefined,
        note: bad ? (errorOf(c) ?? (status ? `HTTP ${status}` : "couldn't open it")) : undefined,
        failed: bad,
      };
    });
    const hosts = [...tally(calls.map((c) => hostOf(urlOf(c))).filter(Boolean)).keys()];
    const pages = new Set(calls.map(urlOf)).size;
    // Failed calls are counted by the row itself; flag pages that loaded
    // but answered with an HTTP error here.
    const httpErrors = calls.filter(
      (c) => !failed(c) && (num(resultOf(c).status) ?? 200) >= 400,
    ).length;
    const note = httpErrors > 0 ? `${httpErrors} returned an error page` : undefined;
    if (pages === 1) {
      return {
        text: `Opened ${truncate(urlOf(calls[0]!).replace(/^https?:\/\/(www\.)?/, ''), 70)}`,
        href: safeHttpUrl(urlOf(calls[0]!)) ?? undefined,
        note,
        items,
      };
    }
    const sites =
      hosts.length === 1
        ? `on ${hosts[0]}`
        : `on ${plural(hosts.length, 'site')} (${listSome(hosts)})`;
    return { text: `Opened ${pages} web pages ${sites}`, note, items };
  },
};

function issueLabel(id: unknown): string {
  const s = String(id ?? '').trim();
  return /^\d+$/.test(s) ? `#${s}` : s || 'an issue';
}

const tracker: SkillSummarizer = {
  match: (s) => s.startsWith('tracker.'),
  kind: 'tracker',
  group: (c) => c.skillName,
  summarize(calls) {
    const skill = calls[0]!.skillName;
    const ok = calls.filter((c) => !failed(c));
    const issueItem = (c: StoryToolCall): ActivityItem => {
      const r = resultOf(c);
      const id = r.id ?? inputOf(c).id;
      const title = str(r.title) ?? str(inputOf(c).title);
      return {
        text: `${issueLabel(id)}${title ? ` ${quote(title, 60)}` : ''}`,
        href: safeHttpUrl(r.url) ?? undefined,
        failed: failed(c),
        note: failed(c) ? (errorOf(c) ?? 'failed') : undefined,
      };
    };
    switch (skill) {
      case 'tracker.list_issues': {
        const issues = ok.flatMap((c) => {
          const list = resultOf(c).issues;
          return Array.isArray(list) ? list.map(obj) : [];
        });
        return {
          text: `Checked the issue tracker (${plural(issues.length, 'issue')} found)`,
          items: issues.slice(0, 20).map((i) => ({
            text: `${issueLabel(i.id)}${str(i.title) ? ` ${quote(String(i.title), 60)}` : ''}`,
            href: safeHttpUrl(i.url) ?? undefined,
          })),
        };
      }
      case 'tracker.get_issue': {
        const items = calls.map(issueItem);
        if (calls.length === 1)
          return { text: `Read issue ${items[0]!.text}`, href: items[0]!.href, items };
        return {
          text: `Read ${calls.length} issues (${listSome(
            calls.map((c) => issueLabel(inputOf(c).id)),
            3,
          )})`,
          items,
        };
      }
      case 'tracker.create_issue': {
        const items = calls.map(issueItem);
        if (calls.length === 1) {
          const title = str(inputOf(calls[0]!).title) ?? 'an issue';
          return { text: `Opened a new issue ${quote(title, 60)}`, href: items[0]!.href, items };
        }
        return { text: `Opened ${calls.length} new issues`, items };
      }
      case 'tracker.comment_issue': {
        const ids = [...tally(calls.map((c) => issueLabel(inputOf(c).id))).keys()];
        return {
          text: `Commented on ${ids.length === 1 ? `issue ${ids[0]}` : `${ids.length} issues (${listSome(ids, 3)})`}`,
          items: calls.map((c) => ({
            text: issueLabel(inputOf(c).id),
            note: truncate(str(inputOf(c).body) ?? '', 120),
          })),
        };
      }
      default:
        return genericSummarizer.summarize(calls);
    }
  },
};

const BUILD_LABELS: Record<string, string> = {
  'build.run_install': 'installed dependencies',
  'build.run_typecheck': 'type check',
  'build.run_lint': 'linter',
  'build.run_unit_tests': 'unit tests',
  'build.run_integration_tests': 'integration tests',
};

const build: SkillSummarizer = {
  match: (s) => s in BUILD_LABELS,
  kind: 'build',
  group: (c) => c.skillName,
  summarize(calls) {
    const label = BUILD_LABELS[calls[0]!.skillName]!;
    const bad = calls.filter(failed).length;
    const last = calls[calls.length - 1]!;
    const outcome = failed(last) ? 'failed' : 'passed';
    const verb =
      calls[0]!.skillName === 'build.run_install' ? 'Installed dependencies' : `Ran the ${label}`;
    const times = calls.length > 1 ? ` ${calls.length} times` : '';
    return {
      text: `${verb}${times}`,
      note:
        calls[0]!.skillName === 'build.run_install'
          ? bad
            ? `${bad} failed`
            : undefined
          : `last run ${outcome}`,
      items: calls.map((c, i) => ({
        text: `Run ${i + 1}`,
        note: briefOf(c) ?? (failed(c) ? 'failed' : 'passed'),
        failed: failed(c),
      })),
    };
  },
};

/** Any skill without its own summarizer: "Used deploy.dev 2 times". */
export const genericSummarizer: SkillSummarizer = {
  match: () => true,
  kind: 'other',
  group: (c) => c.skillName,
  summarize(calls) {
    const skill = calls[0]!.skillName;
    const items = calls.map((c) => ({
      text: briefOf(c) ?? (failed(c) ? 'failed' : 'done'),
      failed: failed(c),
    }));
    if (calls.length === 1) {
      const brief = briefOf(calls[0]!);
      return { text: `Used ${skill}${brief ? `: ${truncate(brief, 90)}` : ''}`, items };
    }
    return { text: `Used ${skill} ${calls.length} times`, items };
  },
};

/** Registry, first match wins. Add new skills here. */
export const SUMMARIZERS: SkillSummarizer[] = [
  readFiles,
  changeFiles,
  searchCode,
  listPaths,
  commit,
  webSearch,
  fetchUrl,
  tracker,
  build,
];

export function summarizerFor(skillName: string): SkillSummarizer {
  return SUMMARIZERS.find((s) => s.match(skillName)) ?? genericSummarizer;
}

/**
 * Fold a step's tool calls into story lines, in the order each group
 * first appeared.
 */
export function summarizeActivity(calls: StoryToolCall[]): ActivityLine[] {
  const ordered = [...calls].sort((a, b) => a.sequence - b.sequence);
  const groups = new Map<string, { s: SkillSummarizer; calls: StoryToolCall[] }>();
  for (const c of ordered) {
    const s = summarizerFor(c.skillName);
    const key = `${s.kind}:${s.group(c)}`;
    const g = groups.get(key) ?? { s, calls: [] };
    g.calls.push(c);
    groups.set(key, g);
  }
  return [...groups.entries()].map(([key, { s, calls: gc }]) => {
    let summary: Summary;
    try {
      summary = s.summarize(gc);
    } catch {
      summary = genericSummarizer.summarize(gc);
    }
    const errors = [
      ...new Set(
        gc
          .filter(failed)
          .map(errorOf)
          .filter((e): e is string => !!e),
      ),
    ].slice(0, 3);
    return {
      key,
      kind: s.kind,
      text: summary.text,
      note: summary.note,
      href: summary.href,
      calls: gc.length,
      failed: gc.filter(failed).length,
      errors,
      items: summary.items ?? [],
    };
  });
}
