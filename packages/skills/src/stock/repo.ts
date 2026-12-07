import path from 'node:path';
import { ValidationError, withClosingKeywords } from '@mergecrew/domain';
import {
  RUN_BRANCH_PREFIX,
  assertValidBranchName,
  gitCurrentBranch,
  gitEnsureRunBranch,
} from '@mergecrew/adapters-vcs';
import type { AnySkill, SkillExecutionContext } from '../types.js';
import {
  deleteWorkspaceFile,
  describeMissingPath,
  isGitMetadataPath,
  isMissingPathError,
  moveWorkspaceFile,
  normalizeWorkspaceRel,
  readWorkspaceFile,
  walkWorkspace,
  writeWorkspaceFile,
} from '../workspace.js';
import { compileSearchRegex, describeAmbiguousEdit, describeEditMiss, looksLikeRegex } from './repo-hints.js';

/** Directories never listed / searched. */
const SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', '.next', 'dist']);

/** Max bytes `repo.search` reads per file. */
const SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Branch the run's commits land on. The runner creates it right after
 * the clone; the commit skill re-asserts it so agent commits can never
 * land on the default branch.
 */
export function runBranchName(runId: string | undefined): string {
  const id = (runId ?? '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 64) || 'run';
  return `${RUN_BRANCH_PREFIX}${id}`;
}

/** Agent-chosen branch names are namespaced under `mergecrew/`. */
export function normalizeAgentBranchName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new ValidationError('branch name must be a non-empty string');
  }
  const trimmed = name.trim();
  const full = trimmed.startsWith(RUN_BRANCH_PREFIX) ? trimmed : `${RUN_BRANCH_PREFIX}${trimmed}`;
  try {
    assertValidBranchName(full);
  } catch (err) {
    throw new ValidationError((err as Error).message);
  }
  return full;
}

async function currentBranch(ctx: SkillExecutionContext): Promise<string | null> {
  if (!ctx.workspacePath) return null;
  // Supervisor-side safe git, not the sandbox: the sandbox's answer is
  // tenant-influenced and becomes the branch the runner pushes.
  return gitCurrentBranch(ctx.workspacePath).catch(() => null);
}

/** Lines `repo.read_file` returns when the caller gives no `limit`. */
const READ_DEFAULT_LINES = 800;

/**
 * Read a workspace file; a missing path becomes a ValidationError that
 * names the nearest existing folder and its entries instead of a bare
 * ENOENT carrying a host path.
 */
async function readExistingFile(ctx: SkillExecutionContext, skill: string, rel: string): Promise<Buffer> {
  try {
    return await readWorkspaceFile(ctx.workspacePath!, rel);
  } catch (err) {
    if (!isMissingPathError(err)) throw err;
    const hint = await describeMissingPath(ctx.workspacePath!, rel, { skipDirs: SKIP_DIRS });
    throw new ValidationError(`${skill}: ${hint} Check the path with repo.list_paths or repo.search.`, {
      code: 'not_found',
    });
  }
}

/** A workspace file's text, or null when it doesn't exist (yet). */
async function readWorkspaceFileIfExists(
  workspacePath: string,
  rel: string,
): Promise<string | null> {
  try {
    return (await readWorkspaceFile(workspacePath, rel)).toString('utf8');
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

const repoReadFile: AnySkill = {
  name: 'repo.read_file',
  description:
    'Read a file from the repository working tree (path relative to the repository root). Large files come back in pages: pass `offset` (1-based first line) and `limit` (line count) to read the rest; the result says which lines it holds and how many the file has. If the path does not exist, the error names the nearest existing folder, its entries and same-named files elsewhere.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 4000 },
    },
    required: ['path'],
    additionalProperties: false,
  },
  sideEffectClass: 'read',
  capabilities: ['fs.read'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.read_file: workspacePath required');
    // Symlink-safe: realpath-confined, O_NOFOLLOW, git metadata denied.
    const buf = await readExistingFile(ctx, 'repo.read_file', input.path);
    const lines = buf.toString('utf8').split('\n');
    const start = Math.max(1, Number(input.offset ?? 1));
    const count = Math.max(1, Math.min(Number(input.limit ?? READ_DEFAULT_LINES), 4000));
    const end = Math.min(lines.length, start + count - 1);
    const content = lines.slice(start - 1, end).join('\n');
    const more = end < lines.length ? `; ${lines.length - end} more lines, read on with offset ${end + 1}` : '';
    return {
      output: { content, startLine: start, endLine: end, totalLines: lines.length },
      brief: `read ${input.path} lines ${start}-${end} of ${lines.length}${more}`,
    };
  },
};

/**
 * Exact find-and-replace inside one file, so an agent can change a few
 * lines of a large file without rewriting (and possibly corrupting) the
 * rest. `old_string` must match exactly once unless `replace_all` is set.
 */
/** True when most of the text's line breaks are CRLF. */
export function usesCrlf(text: string): boolean {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > 0 && crlf >= lf;
}

/** Every bare `\n` in `text` as `\r\n` (existing `\r\n` unchanged). */
export function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

const repoEditFile: AnySkill = {
  name: 'repo.edit_file',
  description:
    'Edit a file by replacing an exact string. `old_string` must be copied exactly from the file (including indentation) and must match exactly one place: include 2-3 surrounding lines to make it unique, or set `replace_all: true` to change every occurrence. If it matches several places the error lists their line numbers; if it matches none the error shows the closest lines. Nothing is changed when the call fails. Prefer this over repo.write_file for changes to existing files.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_string: { type: 'string', minLength: 1 },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['path', 'old_string', 'new_string'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_workspace',
  capabilities: ['fs.write'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.edit_file: workspacePath required');
    const { path } = input;
    let { old_string: oldStr, new_string: newStr } = input;
    if (typeof oldStr !== 'string' || oldStr.length === 0 || typeof newStr !== 'string') {
      throw new ValidationError('repo.edit_file: old_string must be non-empty and new_string a string');
    }
    if (oldStr === newStr) throw new ValidationError('repo.edit_file: old_string and new_string are identical');
    const before = (await readExistingFile(ctx, 'repo.edit_file', path)).toString('utf8');
    let count = countOccurrences(before, oldStr);
    // Files with CRLF line endings: the model writes `\n`. Match (and
    // write) with the file's own line endings instead of failing.
    if (count === 0 && before.includes('\r\n') && oldStr.includes('\n') && !oldStr.includes('\r')) {
      const crlfOld = oldStr.replace(/\n/g, '\r\n');
      const crlfCount = countOccurrences(before, crlfOld);
      if (crlfCount > 0) {
        oldStr = crlfOld;
        newStr = newStr.replace(/\r?\n/g, '\r\n');
        count = crlfCount;
      }
    }
    // The new text's line breaks follow the file: a CRLF file stays CRLF
    // even when old_string matched without any line break (a single line).
    if (usesCrlf(before)) newStr = toCrlf(newStr);
    if (count === 0) {
      throw new ValidationError(describeEditMiss(path, before, oldStr), { code: 'no_match' });
    }
    if (count > 1 && !input.replace_all) {
      throw new ValidationError(describeAmbiguousEdit(path, before, oldStr, count), { code: 'ambiguous_match' });
    }
    const after = input.replace_all ? before.split(oldStr).join(newStr) : before.replace(oldStr, () => newStr);
    await writeWorkspaceFile(ctx.workspacePath, path, after);
    const replacements = input.replace_all ? count : 1;
    return {
      output: { path, replacements },
      brief: `edited ${path} (${replacements} replacement${replacements > 1 ? 's' : ''})`,
    };
  },
};

const repoWriteFile: AnySkill = {
  name: 'repo.write_file',
  description:
    'Write the full contents of a file in the repository working tree, creating parent folders as needed. For small changes to an existing file use repo.edit_file instead.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_workspace',
  capabilities: ['fs.write'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.write_file: workspacePath required');
    if (typeof input.content !== 'string') throw new ValidationError('repo.write_file: content must be a string');
    // Symlink-safe: parent realpath-confined, final component O_NOFOLLOW,
    // no hard links, git metadata denied.
    // Rewriting a CRLF file keeps its line endings (the model writes `\n`).
    const existing = await readWorkspaceFileIfExists(ctx.workspacePath, input.path);
    const content = existing !== null && usesCrlf(existing) ? toCrlf(input.content) : input.content;
    await writeWorkspaceFile(ctx.workspacePath, input.path, content);
    return {
      output: { path: input.path, bytes: Buffer.byteLength(content, 'utf8') },
      brief: `wrote ${input.path}`,
    };
  },
};

/** Most files one `repo.delete_file` call removes. */
const DELETE_MAX_PATHS = 100;

/**
 * Turn a delete / move failure on `rel` into the error the agent sees:
 * a missing path names the nearest existing folder (like repo.read_file),
 * a folder says that only files can be deleted or moved.
 */
async function describeFileOpError(
  ctx: SkillExecutionContext,
  skill: string,
  rel: string,
  err: unknown,
): Promise<never> {
  if (isMissingPathError(err)) {
    const hint = await describeMissingPath(ctx.workspacePath!, rel, { skipDirs: SKIP_DIRS });
    throw new ValidationError(`${skill}: ${hint} Check the path with repo.list_paths.`, {
      code: 'not_found',
    });
  }
  if ((err as { details?: { code?: unknown } })?.details?.code === 'is_dir') {
    throw new ValidationError(
      `${skill}: ${normalizeWorkspaceRel(rel)} is a folder. Only files can be deleted or moved: list it with repo.list_paths and handle its files one by one.`,
      { code: 'is_dir' },
    );
  }
  if (err instanceof ValidationError) {
    throw new ValidationError(
      `${skill}: ${err.message}`,
      (err as { details?: Record<string, unknown> }).details,
    );
  }
  throw err;
}

const repoDeleteFile: AnySkill = {
  name: 'repo.delete_file',
  description:
    'Delete files from the repository working tree: `path` for one file, or `paths` for several (up to 100). Files only, not folders. Every path is checked first; if any is missing or refused, nothing is deleted and the error says which. Use it to remove scratch or probe files you created before you commit, or files the task makes obsolete. repo.git.commit records the deletion.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' }, maxItems: DELETE_MAX_PATHS },
    },
    additionalProperties: false,
  },
  sideEffectClass: 'write_workspace',
  capabilities: ['fs.write'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.delete_file: workspacePath required');
    const requested = [
      ...(typeof input.path === 'string' ? [input.path] : []),
      ...(Array.isArray(input.paths) ? input.paths : []),
    ];
    if (requested.length === 0 || requested.some((p) => typeof p !== 'string' || p.length === 0)) {
      throw new ValidationError('repo.delete_file: give `path` or `paths` (non-empty strings)');
    }
    if (requested.length > DELETE_MAX_PATHS) {
      throw new ValidationError(`repo.delete_file: at most ${DELETE_MAX_PATHS} paths per call`);
    }
    // `./a` and `a` are one file; absolute and `..` paths stay as given (and are refused).
    const paths = [
      ...new Set(requested.map((p: string) => path.posix.normalize(p.replace(/\\/g, '/')))),
    ];
    // Check every path before deleting any, so a bad path changes nothing.
    for (const p of paths) {
      await deleteWorkspaceFile(ctx.workspacePath, p, { checkOnly: true }).catch((err) =>
        describeFileOpError(ctx, 'repo.delete_file', p, err),
      );
    }
    for (const p of paths) {
      await deleteWorkspaceFile(ctx.workspacePath, p).catch((err) =>
        describeFileOpError(ctx, 'repo.delete_file', p, err),
      );
    }
    return {
      output: { deleted: paths },
      brief: paths.length === 1 ? `deleted ${paths[0]}` : `deleted ${paths.length} files`,
    };
  },
};

const repoMoveFile: AnySkill = {
  name: 'repo.move_file',
  description:
    'Move or rename a file in the repository working tree (`from` and `to` relative to the repository root), creating the destination folders as needed. Files only, not folders; refuses to overwrite an existing file. The content is unchanged; update imports and references with repo.edit_file. repo.git.commit records the rename.',
  inputSchema: {
    type: 'object',
    properties: {
      from: { type: 'string' },
      to: { type: 'string' },
    },
    required: ['from', 'to'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_workspace',
  capabilities: ['fs.write'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.move_file: workspacePath required');
    const { from, to } = input;
    if (
      typeof from !== 'string' ||
      from.length === 0 ||
      typeof to !== 'string' ||
      to.length === 0
    ) {
      throw new ValidationError('repo.move_file: `from` and `to` must be non-empty strings');
    }
    // The destination's folders are created, so a missing path is the source.
    await moveWorkspaceFile(ctx.workspacePath, from, to).catch((err) =>
      describeFileOpError(ctx, 'repo.move_file', from, err),
    );
    const src = normalizeWorkspaceRel(from);
    const dst = normalizeWorkspaceRel(to);
    return { output: { from: src, to: dst }, brief: `moved ${src} to ${dst}` };
  },
};

const LIST_DEFAULT_MAX = 500;

const repoListPaths: AnySkill = {
  name: 'repo.list_paths',
  description:
    'List the files under a folder of the repository, recursively (`dir` relative to the repository root, default the root; `max` caps the count, default 500). Skips node_modules, dist, .next and git metadata. Never fails for a missing or empty folder: it returns an empty `paths` list with a `note` saying why (for a missing folder, the nearest existing folder and its entries).',
  inputSchema: {
    type: 'object',
    properties: { dir: { type: 'string' }, max: { type: 'integer', minimum: 1 } },
    additionalProperties: false,
  },
  sideEffectClass: 'read',
  capabilities: ['fs.read'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.list_paths: workspacePath required');
    const max = Math.max(1, Number(input.max ?? LIST_DEFAULT_MAX) || LIST_DEFAULT_MAX);
    const dir = typeof input.dir === 'string' && input.dir.trim() ? input.dir.trim() : '.';
    const out: string[] = [];
    let truncated = false;
    try {
      // Never follows symlinks (files or directories); skips git metadata.
      await walkWorkspace(
        ctx.workspacePath,
        dir,
        async (rel) => {
          if (out.length >= max) {
            truncated = true;
            return false;
          }
          out.push(rel);
          return true;
        },
        { skipDirs: SKIP_DIRS },
      );
    } catch (err) {
      if (isMissingPathError(err)) {
        const note = await describeMissingPath(ctx.workspacePath, dir, { skipDirs: SKIP_DIRS });
        return { output: { paths: [], exists: false, note }, brief: `${normalizeWorkspaceRel(dir)} not found` };
      }
      if ((err as { details?: { code?: unknown } })?.details?.code === 'not_dir') {
        const note = `${normalizeWorkspaceRel(dir)} is a file, not a folder. Read it with repo.read_file, or list its folder instead.`;
        return { output: { paths: [], exists: true, note }, brief: `${normalizeWorkspaceRel(dir)} is a file` };
      }
      throw err;
    }
    if (out.length === 0) {
      const note = `${normalizeWorkspaceRel(dir) || 'The repository'} exists but has no files (it is empty, or holds only skipped folders such as node_modules, dist, .next or symlinks).`;
      return { output: { paths: [], exists: true, note }, brief: '0 paths (empty folder)' };
    }
    if (truncated) {
      const note = `Stopped at ${max} paths; there are more. List a sub-folder with \`dir\`, raise \`max\`, or use repo.search.`;
      return { output: { paths: out, truncated: true, note }, brief: `${out.length} paths (truncated)` };
    }
    return { output: { paths: out }, brief: `${out.length} paths` };
  },
};

const repoSearch: AnySkill = {
  name: 'repo.search',
  description:
    'Search file contents line by line; returns path, line number and a preview per hit. By default `query` is a literal, case-insensitive substring. Set `regex: true` for a JavaScript regular expression (case-sensitive unless `ignore_case: true`); a leading (?i), (?m) or (?s) is accepted as a flag. Escape literal ( ) [ ] { } . * + ? | \\ in regex mode, or search literally instead. An invalid pattern returns an error that says how to fix it.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1 },
      regex: { type: 'boolean' },
      ignore_case: { type: 'boolean' },
      max: { type: 'integer', minimum: 1 },
    },
    required: ['query'],
    additionalProperties: false,
  },
  sideEffectClass: 'read',
  capabilities: ['fs.read'],
  async execute(input: any, ctx) {
    if (!ctx.workspacePath) throw new ValidationError('repo.search: workspacePath required');
    if (typeof input.query !== 'string' || input.query.length === 0) {
      throw new ValidationError('repo.search: query must be a non-empty string');
    }
    const ws = ctx.workspacePath;
    const max = input.max ?? 200;
    // Literal search stays case-insensitive by default; regex search is
    // case-sensitive unless asked (or the pattern starts with `(?i)`).
    const re = input.regex
      ? compileSearchRegex(input.query, { ignoreCase: input.ignore_case === true })
      : new RegExp(escapeRegex(input.query), input.ignore_case === false ? '' : 'i');
    const matches: { path: string; line: number; preview: string }[] = [];
    await walkWorkspace(
      ws,
      '.',
      async (rel) => {
        if (matches.length >= max) return false;
        let buf: string;
        try {
          // Each file is re-opened through the symlink-safe reader.
          buf = (await readWorkspaceFile(ws, rel, { maxBytes: SEARCH_MAX_FILE_BYTES })).toString('utf8');
        } catch {
          return true; /* binary, too large, unreadable or swapped */
        }
        const lines = buf.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i] ?? '')) {
            matches.push({ path: rel, line: i + 1, preview: lines[i]!.slice(0, 240) });
            if (matches.length >= max) return false;
          }
        }
        return true;
      },
      { skipDirs: SKIP_DIRS },
    );
    if (matches.length === 0 && !input.regex && looksLikeRegex(input.query)) {
      const note = 'No hits. The query was searched as literal text; set regex: true if it is a pattern.';
      return { output: { matches, note }, brief: '0 hits (literal search)' };
    }
    return { output: { matches }, brief: `${matches.length} hits` };
  },
};

/**
 * Staged-path guard applied inside the commit (after `git add -A`, before
 * the commit object is written). Git metadata can never be committed;
 * the runner adds its hard-block policy via `ctx.config.commitGuard`.
 */
function buildCommitGuard(ctx: SkillExecutionContext): (paths: string[]) => Promise<void> {
  const extra = (ctx.config as { commitGuard?: (paths: string[]) => void | Promise<void> } | undefined)
    ?.commitGuard;
  return async (paths: string[]) => {
    const meta = paths.filter((p) => isGitMetadataPath(p));
    if (meta.length > 0) {
      throw new ValidationError(`repo.git.commit: refusing to commit git metadata: ${meta.slice(0, 5).join(', ')}`);
    }
    if (typeof extra === 'function') await extra(paths);
  };
}

const repoCommit: AnySkill = {
  name: 'repo.git.commit',
  description: 'Stage and commit current workspace changes.',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      type: { type: 'string' },
      scope: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } },
    },
    required: ['message'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_external',
  // A commit in the workspace; only open_pr pushes it.
  runsInDryRun: true,
  capabilities: ['git.commit'],
  async execute(input: any, ctx) {
    if (!ctx.adapters.vcs || !ctx.workspacePath)
      throw new ValidationError('repo.git.commit: vcs adapter and workspace required');
    const subject = input.type
      ? `${input.type}${input.scope ? `(${input.scope})` : ''}: ${input.message}`
      : input.message;
    // Never commit on the default branch / detached HEAD: make sure HEAD
    // is on a runner-owned `mergecrew/` branch first.
    await gitEnsureRunBranch(ctx.workspacePath, runBranchName(ctx.runId));
    const sha = await ctx.adapters.vcs.commit(ctx.workspacePath, {
      message: subject,
      authorName: 'Mergecrew Bot',
      authorEmail: `mergecrew@${ctx.organizationId}.mergecrew.dev`,
      guardStagedPaths: buildCommitGuard(ctx),
    });
    const branch = await currentBranch(ctx);
    return {
      output: { sha, branch, message: subject },
      brief: `commit ${sha.slice(0, 7)} ${subject}`,
    };
  },
};

const repoCreateBranch: AnySkill = {
  name: 'repo.git.create_branch',
  description:
    'Create a new branch (namespaced under mergecrew/) from the current HEAD, a local branch, or origin/<branch>.',
  inputSchema: {
    type: 'object',
    properties: { name: { type: 'string' }, from: { type: 'string' } },
    required: ['name'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_workspace',
  capabilities: ['git.write'],
  async execute(input: any, ctx) {
    if (!ctx.adapters.vcs || !ctx.workspacePath)
      throw new ValidationError('repo.git.create_branch: vcs adapter and workspace required');
    const name = normalizeAgentBranchName(input.name);
    // `from` is resolved against a ref allowlist inside the adapter
    // (HEAD / local branch / origin/<branch>) and never reaches git as a
    // raw argument.
    try {
      await ctx.adapters.vcs.createBranch(ctx.workspacePath, name, input.from ?? 'HEAD');
    } catch (err: any) {
      if (err?.name === 'GitRefError') throw new ValidationError(err.message);
      throw err;
    }
    return { output: { branch: name }, brief: `branch ${name}` };
  },
};

const repoOpenPr: AnySkill = {
  name: 'repo.git.open_pr',
  description: 'Push the current branch and open a Pull Request.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      body: { type: 'string' },
      base: { type: 'string' },
    },
    required: ['title', 'body'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_external',
  capabilities: ['git.write', 'net.outbound'],
  async execute(input: any, ctx) {
    if (!ctx.adapters.vcs || !ctx.workspacePath)
      throw new ValidationError('repo.git.open_pr: vcs adapter and workspace required');
    const { connectedRepo, branch } = readWorkspaceMeta(ctx);
    const configuredBase = connectedRepo.basePrBranch ?? connectedRepo.defaultBranch;
    const base = input.base ?? configuredBase;
    if (base !== configuredBase && base !== connectedRepo.defaultBranch) {
      throw new ValidationError(`repo.git.open_pr: base must be ${configuredBase}`);
    }
    // Refuses the base / default branch and anything outside mergecrew/.
    await ctx.adapters.vcs.push(ctx.workspacePath, branch, connectedRepo, {
      protectedBranches: [configuredBase, connectedRepo.defaultBranch],
    });
    // Tasks that came from issues on this repo: the PR closes them.
    const closesIssues = ctx.config?.closesIssues;
    const closes = typeof closesIssues === 'function' ? await (closesIssues as () => Promise<number[]>)() : [];
    const pr = await ctx.adapters.vcs.openPullRequest(connectedRepo, {
      head: branch,
      base,
      title: input.title,
      body: withClosingKeywords(String(input.body ?? ''), closes),
    });
    return { output: pr, brief: `PR #${pr.number}` };
  },
};

const repoCommentPr: AnySkill = {
  name: 'repo.git.comment_pr',
  description: 'Post a comment on a Pull Request.',
  inputSchema: {
    type: 'object',
    properties: { number: { type: 'integer' }, body: { type: 'string' } },
    required: ['number', 'body'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_external',
  capabilities: ['net.outbound'],
  async execute(input: any, ctx) {
    if (!ctx.adapters.vcs) throw new ValidationError('repo.git.comment_pr: vcs adapter required');
    const { connectedRepo } = readWorkspaceMeta(ctx);
    // Trusted-only intake: no acting on PRs from outside contributors
    // unless a maintainer approved them with the label.
    await ctx.adapters.vcs.assertPullRequestEligible?.(connectedRepo, input.number);
    await ctx.adapters.vcs.commentOnPullRequest(connectedRepo, input.number, input.body);
    return { output: { ok: true }, brief: `commented on #${input.number}` };
  },
};

const repoRevertPr: AnySkill = {
  name: 'repo.git.revert_pr',
  description: 'Open a revert PR for a previously merged Pull Request.',
  inputSchema: {
    type: 'object',
    properties: { number: { type: 'integer' } },
    required: ['number'],
    additionalProperties: false,
  },
  sideEffectClass: 'write_external',
  capabilities: ['git.write', 'net.outbound'],
  async execute(input: any, ctx) {
    if (!ctx.adapters.vcs) throw new ValidationError('repo.git.revert_pr: vcs adapter required');
    const { connectedRepo } = readWorkspaceMeta(ctx);
    await ctx.adapters.vcs.assertPullRequestEligible?.(connectedRepo, input.number);
    const r = await ctx.adapters.vcs.revertPullRequest(connectedRepo, input.number);
    return { output: r, brief: `revert PR #${input.number} → #${r.revertPrNumber}` };
  },
};

export const repoSkills: AnySkill[] = [
  repoReadFile,
  repoWriteFile,
  repoEditFile,
  repoDeleteFile,
  repoMoveFile,
  repoListPaths,
  repoSearch,
  repoCommit,
  repoCreateBranch,
  repoOpenPr,
  repoCommentPr,
  repoRevertPr,
];

// ─── helpers ─────────────────────────────────────────────────────────────────

function readWorkspaceMeta(ctx: any): {
  connectedRepo: {
    installationId: string;
    repoFullName: string;
    defaultBranch: string;
    basePrBranch?: string | null;
  };
  branch: string;
} {
  const cfg = ctx.config?.repoMeta as
    | { connectedRepo: any; branch: string }
    | undefined;
  if (!cfg) throw new ValidationError('skill config missing repoMeta');
  return cfg;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
