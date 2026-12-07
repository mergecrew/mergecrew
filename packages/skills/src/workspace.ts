import path from 'node:path';
import { promises as fs } from 'node:fs';
import { ValidationError } from '@mergecrew/domain';
import {
  WorkspacePathError,
  isGitMetadataPath as coreIsGitMetadataPath,
  safeDeleteWorkspaceFile,
  safeMoveWorkspaceFile,
  safeReadWorkspaceFile,
  safeResolveWorkspaceDir,
  safeWriteWorkspaceFile,
  walkWorkspaceFiles,
} from '@mergecrew/sandbox-driver';

/**
 * Resolve a user-supplied workspace-relative path to an absolute path inside
 * `workspacePath` and assert it stays inside. Returns the normalized absolute
 * path.
 *
 * Rejects:
 *  - absolute paths (`/etc/passwd`)
 *  - `..` traversal (`a/../../b`, `../../../etc/passwd`)
 *  - paths containing a NUL byte (`a/b\0evil`)
 *  - empty strings (no implicit "workspace root" — callers ask explicitly with `.`)
 *  - paths whose normalized form lands outside `workspacePath`
 *  - ZIP-slip-style names like `..\\evil` on Windows (normalized via path.resolve)
 *
 * Does NOT touch the filesystem — symlink-escape is a separate check in
 * `assertNoSymlinkEscape` so callers can opt out of the I/O cost for
 * paths that don't exist yet (e.g. about-to-write).
 *
 * Threat #554 / T-10 — the runner-isolation EPIC's path-traversal gate.
 */
export function resolveWorkspacePath(workspacePath: string, rel: string): string {
  if (typeof rel !== 'string') {
    throw new ValidationError(`path must be a string`);
  }
  if (rel.length === 0) {
    throw new ValidationError(`path must not be empty (use "." for the workspace root)`);
  }
  if (rel.includes('\0')) {
    throw new ValidationError(`path contains a NUL byte`);
  }
  if (path.isAbsolute(rel)) {
    throw new ValidationError(`absolute paths are not allowed: ${rel}`);
  }
  const root = path.resolve(workspacePath);
  const abs = path.resolve(root, rel);
  // Use path.relative — handles cross-platform separators + normalization.
  const relFromRoot = path.relative(root, abs);
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new ValidationError(`path escapes workspace: ${rel}`);
  }
  return abs;
}

/**
 * Read-time symlink-escape check (#554 T-10). Resolves any symlinks in
 * `absPath` via `fs.realpath` and asserts the real path still lives
 * inside `workspacePath`. Use this for read operations on paths that
 * already exist; for new files, call `resolveWorkspacePath` and skip
 * this — there's nothing to follow.
 *
 * Throws `ValidationError` when the path realpath-escapes; throws the
 * underlying ENOENT/EACCES if the path doesn't exist or isn't readable
 * so callers can distinguish "missing file" from "attacker-controlled
 * symlink".
 */
export async function assertNoSymlinkEscape(
  workspacePath: string,
  absPath: string,
): Promise<void> {
  const root = await fs.realpath(workspacePath).catch(() => path.resolve(workspacePath));
  const real = await fs.realpath(absPath);
  const relFromRoot = path.relative(root, real);
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new ValidationError(`path escapes workspace via symlink: ${absPath} → ${real}`);
  }
}

/**
 * Convenience: resolve + immediately verify no symlink escape. Use for
 * read paths where the file is expected to exist. Returns the realpath
 * (which is what callers usually want to pass to fs.readFile so the
 * read happens at the realpath, not the symlink).
 */
export async function resolveExistingWorkspacePath(
  workspacePath: string,
  rel: string,
): Promise<string> {
  const abs = resolveWorkspacePath(workspacePath, rel);
  await assertNoSymlinkEscape(workspacePath, abs);
  return fs.realpath(abs);
}

/**
 * Back-compat alias — old callers used this name. New code should use
 * `resolveWorkspacePath` (matches the #580 acceptance criterion).
 */
export const resolveInWorkspace = resolveWorkspacePath;

// ─── symlink-safe workspace I/O (runner-isolation hardening) ────────────────
//
// Every agent-driven read / write / list / search of the workspace goes
// through these helpers. The core lives in `@mergecrew/sandbox-driver`
// (shared with the drivers' file bridge); this layer maps its errors to
// `ValidationError` so the skill executor surfaces them as tool errors.
//
// Design note: file I/O for the stock repo skills still runs in the
// supervisor process (moving it behind `driver.exec` would need a
// per-driver binary-safe transport and a large refactor of every
// driver). Instead every path is realpath-confined, the final component
// is opened with O_NOFOLLOW, and on Linux the open goes through a pinned
// directory fd that is re-verified via /proc/self/fd — race-free against
// a sandbox process swapping directories for symlinks.

/** True for `.git/**`, `.gitmodules`, `.gitattributes` (any depth). */
export const isGitMetadataPath = coreIsGitMetadataPath;

function toValidation(err: unknown): never {
  if (err instanceof WorkspacePathError) throw new ValidationError(err.message, { code: err.code });
  throw err;
}

/** Read a workspace file (symlink-safe, git metadata denied). */
export async function readWorkspaceFile(
  workspacePath: string,
  rel: string,
  opts: { maxBytes?: number } = {},
): Promise<Buffer> {
  return safeReadWorkspaceFile(workspacePath, rel, opts).catch(toValidation);
}

/** Write a workspace file (symlink-safe, git metadata denied). */
export async function writeWorkspaceFile(
  workspacePath: string,
  rel: string,
  data: string | Buffer,
): Promise<void> {
  return safeWriteWorkspaceFile(workspacePath, rel, data).catch(toValidation);
}

/**
 * Delete a workspace file (symlink-safe, git metadata denied, folders
 * refused). `checkOnly` runs every check without deleting.
 */
export async function deleteWorkspaceFile(
  workspacePath: string,
  rel: string,
  opts: { checkOnly?: boolean } = {},
): Promise<void> {
  return safeDeleteWorkspaceFile(workspacePath, rel, opts).catch(toValidation);
}

/** Move a workspace file (symlink-safe, git metadata denied, no overwrite). */
export async function moveWorkspaceFile(
  workspacePath: string,
  from: string,
  to: string,
): Promise<void> {
  return safeMoveWorkspaceFile(workspacePath, from, to).catch(toValidation);
}

/**
 * Walk regular files under `rel` (default the workspace root). Never
 * follows symlinks; skips git metadata and `skipDirs`. `visit` gets the
 * workspace-relative path; return false to stop.
 */
export async function walkWorkspace(
  workspacePath: string,
  rel: string,
  visit: (rel: string) => Promise<boolean | void>,
  opts: { skipDirs?: ReadonlySet<string> } = {},
): Promise<void> {
  const { root, dir } = await safeResolveWorkspaceDir(workspacePath, rel).catch(toValidation);
  await walkWorkspaceFiles(root, dir, (_abs, relPath) => visit(relPath), opts);
}

// ─── hints for paths that do not exist ──────────────────────────────────────
//
// Agents that guess a wrong path otherwise get a bare ENOENT (with a host
// path in it) and retry blindly. These helpers turn it into one sentence
// that names the nearest existing folder and what is in it.

/** True for the raw "path does not exist" errors fs throws. */
export function isMissingPathError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `./a//b/` → `a/b`; `.` or empty → ``. */
export function normalizeWorkspaceRel(rel: string): string {
  return String(rel ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0 && s !== '.')
    .join('/');
}

/**
 * Immediate entries of a workspace directory (names only, directories
 * suffixed with `/`), skipping symlinks and git metadata like the walker.
 * Returns null when `rel` is not an existing directory inside the
 * workspace.
 */
export async function listWorkspaceDirEntries(workspacePath: string, rel: string): Promise<string[] | null> {
  let dir: string;
  try {
    ({ dir } = await safeResolveWorkspaceDir(workspacePath, rel));
  } catch {
    return null;
  }
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return null;
  return entries
    .filter((e) => !e.isSymbolicLink() && !isGitMetadataPath(e.name) && (e.isDirectory() || e.isFile()))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
}

/**
 * One short, actionable message for a workspace path that does not
 * exist: the nearest existing parent folder, a few of its entries
 * (closest names first) and, for file names, up to three files with the
 * same name elsewhere in the repository.
 */
export async function describeMissingPath(
  workspacePath: string,
  rel: string,
  opts: { skipDirs?: ReadonlySet<string> } = {},
): Promise<string> {
  const norm = normalizeWorkspaceRel(rel);
  const segments = norm.split('/').filter(Boolean);
  const parts = [`${norm || rel} does not exist.`];
  for (let i = segments.length - 1; i >= 0; i--) {
    const parent = segments.slice(0, i).join('/');
    const entries = await listWorkspaceDirEntries(workspacePath, parent || '.');
    if (!entries) continue;
    const ranked = rankByNameSimilarity(segments[i] ?? '', entries);
    const shown = ranked.slice(0, 8);
    const more = entries.length > shown.length ? `, … (${entries.length - shown.length} more)` : '';
    parts.push(
      `Nearest existing folder: ${parent || '. (repository root)'}, which contains: ${
        shown.length ? shown.join(', ') + more : '(nothing)'
      }.`,
    );
    break;
  }
  const base = segments[segments.length - 1];
  if (base && base.includes('.')) {
    const found: string[] = [];
    let visited = 0;
    await walkWorkspace(
      workspacePath,
      '.',
      async (p) => {
        visited++;
        if (path.basename(p) === base) found.push(p.split(path.sep).join('/'));
        return found.length < 3 && visited < 20_000;
      },
      opts,
    ).catch(() => undefined);
    if (found.length) parts.push(`Files with that name elsewhere: ${found.join(', ')}.`);
  }
  return parts.join(' ');
}

/** Entries with names close to `target` first; the rest keep their order. */
function rankByNameSimilarity(target: string, names: string[]): string[] {
  const t = target.toLowerCase();
  const score = (n: string): number => {
    const s = n.replace(/\/$/, '').toLowerCase();
    if (s === t) return 3;
    if (t && (s.startsWith(t) || t.startsWith(s))) return 2;
    const d = diceSimilarity(s, t);
    return d >= 0.4 ? d : 0;
  };
  return names
    .map((n, i) => ({ n, i, s: score(n) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.n);
}

/** Bigram Dice coefficient in [0, 1]: a cheap fuzzy match for hints. */
export function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      grams.set(g, n - 1);
      hits++;
    }
  }
  return (2 * hits) / (a.length - 1 + b.length - 1);
}
