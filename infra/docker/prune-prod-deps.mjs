#!/usr/bin/env node
// Drop packages a service image never loads from a pnpm `--prod` install
// (#929). Used by the prod-deps stage of the service Dockerfiles.
//
//   node prune-prod-deps.mjs <repo-root> --entry apps/orchestrator \
//     [--entry apps/eval-runner] --drop prisma --drop typescript
//
// Why: @mergecrew/db depends on the Prisma CLI (`prisma`) for its
// generate / migrate scripts, and @prisma/client lists `prisma` and
// `typescript` as optional peers. pnpm records resolved optional peers
// as optional dependencies, so `pnpm install --prod` puts the whole CLI
// (Prisma Studio, the `prisma dev` server with an embedded Postgres,
// the schema engine, TypeScript, React) into every service image, about
// 200 MB each. Only the `migrate` one-shot runs the CLI, and it uses the
// api image.
//
// How: walk the dependency graph from each entry package (following the
// symlinks pnpm creates, including workspace links into packages/*),
// skipping edges whose package name is in --drop. Every directory under
// node_modules/.pnpm that the walk never reaches is only reachable
// through a dropped edge, so it is removed, together with the symlinks
// and .bin shims that pointed at it. A package that is also reachable
// some other way is kept, so a dropped name never takes a shared
// dependency with it.
//
// --dry-run prints what would be removed and the size, and changes
// nothing.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const root = path.resolve(args.shift() ?? '.');
const entries = [];
const drop = new Set();
let dryRun = false;
while (args.length) {
  const a = args.shift();
  if (a === '--entry') entries.push(path.resolve(root, args.shift()));
  else if (a === '--drop') drop.add(args.shift());
  else if (a === '--dry-run') dryRun = true;
  else {
    console.error(`unknown argument: ${a}`);
    process.exit(2);
  }
}
if (entries.length === 0) {
  console.error('at least one --entry is required');
  process.exit(2);
}

const store = path.join(root, 'node_modules', '.pnpm');
if (!fs.existsSync(store)) {
  console.error(`no pnpm virtual store at ${store}`);
  process.exit(2);
}

/** `.pnpm/<id>` for a real path inside the store, else null. */
function storeId(real) {
  const rel = path.relative(store, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep)[0];
}

/** Child package dirs of a node_modules dir: name -> path (scoped names included). */
function listNodeModules(dir) {
  const out = new Map();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === '.bin' || name === '.pnpm' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (name.startsWith('@')) {
      let scoped = [];
      try {
        scoped = fs.readdirSync(p);
      } catch {}
      for (const s of scoped) out.set(`${name}/${s}`, path.join(p, s));
    } else {
      out.set(name, p);
    }
  }
  return out;
}

const reachedIds = new Set();
const visited = new Set();

/** Visit the package at `pkgDir` (a real path) and everything it depends on. */
function visit(pkgDir) {
  if (visited.has(pkgDir)) return;
  visited.add(pkgDir);
  const id = storeId(pkgDir);
  let depsDir;
  if (id) {
    reachedIds.add(id);
    // pnpm layout: .pnpm/<id>/node_modules/<name> is the package, and
    // its dependencies are its siblings in .pnpm/<id>/node_modules.
    depsDir = path.join(store, id, 'node_modules');
  } else {
    // A workspace package (apps/*, packages/*): its own node_modules.
    depsDir = path.join(pkgDir, 'node_modules');
  }
  for (const [name, p] of listNodeModules(depsDir)) {
    if (drop.has(name)) continue;
    let real;
    try {
      real = fs.realpathSync(p);
    } catch {
      continue;
    }
    if (real === pkgDir) continue;
    visit(real);
  }
  // Packages that ship their own nested node_modules keep them as is.
}

for (const e of entries) visit(fs.realpathSync(e));

function duBytes(p) {
  let total = 0;
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  for (const n of fs.readdirSync(p)) total += duBytes(path.join(p, n));
  return total;
}

const removable = fs
  .readdirSync(store)
  .filter((id) => id !== 'node_modules' && !id.startsWith('.') && !reachedIds.has(id))
  .sort();

let bytes = 0;
for (const id of removable) bytes += duBytes(path.join(store, id));
console.log(
  `prune-prod-deps: ${dryRun ? 'would remove' : 'removing'} ${removable.length} packages ` +
    `(${(bytes / 1024 / 1024).toFixed(1)} MB) reachable only through: ${[...drop].join(', ')}`,
);
for (const id of removable) console.log(`  - ${id}`);
if (dryRun) process.exit(0);

for (const id of removable) fs.rmSync(path.join(store, id), { recursive: true, force: true });

// Dangling symlinks (workspace node_modules, the hoisted
// .pnpm/node_modules) and the .bin shims of the dropped packages.
function sweep(dir, depth) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const p = path.join(dir, n);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      if (!fs.existsSync(p)) fs.rmSync(p, { force: true });
    } else if (st.isDirectory() && depth > 0) {
      sweep(p, depth - 1);
    }
  }
}
const nodeModulesDirs = [path.join(root, 'node_modules'), path.join(store, 'node_modules')];
for (const group of ['apps', 'packages']) {
  const g = path.join(root, group);
  if (!fs.existsSync(g)) continue;
  for (const n of fs.readdirSync(g)) nodeModulesDirs.push(path.join(g, n, 'node_modules'));
}
for (const dir of nodeModulesDirs) {
  sweep(dir, 1);
  const bin = path.join(dir, '.bin');
  for (const name of drop) {
    const base = name.split('/').pop();
    for (const shim of [base, `${base}.cmd`, `${base}.ps1`])
      fs.rmSync(path.join(bin, shim), { force: true });
  }
}
