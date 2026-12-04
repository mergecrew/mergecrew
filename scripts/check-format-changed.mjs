#!/usr/bin/env node
/**
 * Prettier check on the lines a branch changes, not the whole repo.
 *
 * Most of the repo predates the Prettier config, and reformatting it in one
 * go would conflict with every open branch. Reformatting every file a branch
 * touches has the same problem on a smaller scale: a one-line fix in a large
 * file would drag hundreds of formatting-only lines into the diff. So until
 * the coordinated full reformat lands (CONTRIBUTING.md § Lint and
 * formatting), CI only asks that the lines you add or change are formatted.
 * New files must be fully formatted.
 *
 * Usage:
 *   pnpm format:changed                 check vs origin/main
 *   pnpm format:changed --write         apply Prettier's fixes to those lines only
 *   node scripts/check-format-changed.mjs [--write] [base-ref]
 *
 * "Changed" means added or modified lines between the merge base with
 * <base-ref> and the working tree (so uncommitted edits count locally), plus
 * untracked files. Deleted files, file types Prettier has no parser for, and
 * paths in .prettierignore are skipped.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as prettier from 'prettier';

const args = process.argv.slice(2);
const write = args.includes('--write');
const base = args.find((a) => !a.startsWith('--')) ?? 'origin/main';

function git(gitArgs, { allowExit1 = false } = {}) {
  try {
    return execFileSync('git', gitArgs, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  } catch (err) {
    // `git diff --no-index` exits 1 when the inputs differ.
    if (allowExit1 && err.status === 1) return err.stdout;
    throw err;
  }
}

/** Parse `git diff -U0` output into { file -> [[start, end], ...] } (new-side lines, inclusive). */
function parseHunks(diff) {
  const out = new Map();
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.slice('+++ b/'.length);
      if (file && !out.has(file)) out.set(file, []);
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[3]);
      const count = m[4] === undefined ? 1 : Number(m[4]);
      if (count > 0) out.get(file).push([start, start + count - 1]);
    }
  }
  return out;
}

/** Hunks of `git diff --no-index -U0 a b`, with both sides' line ranges. */
function formatHunks(original, formatted) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fmt-changed-'));
  try {
    const a = path.join(dir, 'a');
    const b = path.join(dir, 'b');
    writeFileSync(a, original);
    writeFileSync(b, formatted);
    const diff = git(['diff', '--no-index', '--no-color', '-U0', a, b], { allowExit1: true });
    const hunks = [];
    const lines = diff.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
      if (!m) continue;
      const hunk = {
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        added: [],
      };
      for (let j = i + 1; j < lines.length && !lines[j].startsWith('@@'); j++) {
        if (lines[j].startsWith('+')) hunk.added.push(lines[j].slice(1));
      }
      hunks.push(hunk);
    }
    return hunks;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function touches(hunk, ranges) {
  // A pure insertion (oldCount 0) sits between oldStart and oldStart + 1.
  const lo = hunk.oldStart;
  const hi = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart + hunk.oldCount - 1;
  return ranges.some(([s, e]) => s <= hi && e >= lo);
}

/** Apply only the selected hunks to `original` (hunks are in ascending order). */
function applyHunks(original, hunks) {
  const src = original.split('\n');
  const out = [];
  let next = 1; // next 1-based source line to copy
  for (const h of hunks) {
    const copyUntil = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    out.push(...src.slice(next - 1, copyUntil), ...h.added);
    next = copyUntil + 1;
    next += h.oldCount;
  }
  out.push(...src.slice(next - 1));
  return out.join('\n');
}

const root = git(['rev-parse', '--show-toplevel']).trim();
process.chdir(root);
const mergeBase = git(['merge-base', base, 'HEAD']).trim();

const changed = parseHunks(git(['diff', '-U0', '--no-color', '--diff-filter=ACMR', mergeBase]));
for (const f of git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0')) {
  if (f) changed.set(f, [[1, Number.MAX_SAFE_INTEGER]]);
}

const ignorePath = path.join(root, '.prettierignore');
const failures = [];
let checked = 0;
for (const [file, ranges] of [...changed].sort(([a], [b]) => a.localeCompare(b))) {
  if (ranges.length === 0) continue;
  const info = await prettier.getFileInfo(file, { ignorePath, withNodeModules: false });
  if (info.ignored || !info.inferredParser) continue;
  checked++;
  const original = readFileSync(file, 'utf8');
  const options = (await prettier.resolveConfig(file)) ?? {};
  let formatted;
  try {
    formatted = await prettier.format(original, { ...options, filepath: file });
  } catch (err) {
    failures.push({ file, lines: [], error: String(err?.message ?? err).split('\n')[0] });
    continue;
  }
  if (formatted === original) continue;
  const relevant = formatHunks(original, formatted).filter((h) => touches(h, ranges));
  if (relevant.length === 0) continue;
  if (write) {
    writeFileSync(file, applyHunks(original, relevant));
    console.log(`formatted ${file} (${relevant.length} hunk(s))`);
  } else {
    failures.push({
      file,
      lines: relevant.map((h) =>
        h.oldCount > 1 ? `${h.oldStart}-${h.oldStart + h.oldCount - 1}` : `${h.oldStart}`,
      ),
    });
  }
}

if (failures.length > 0) {
  console.error('Prettier would change lines this branch adds or modifies:');
  for (const f of failures) {
    console.error(`  ${f.file}${f.error ? `: ${f.error}` : `: line(s) ${f.lines.join(', ')}`}`);
  }
  console.error('\nFix with `pnpm format:changed --write` (rewrites only those lines).');
  process.exit(1);
}
console.log(`Prettier: changed lines in ${checked} file(s) are formatted.`);
