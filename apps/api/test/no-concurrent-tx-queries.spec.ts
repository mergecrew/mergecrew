/**
 * Source check (#902): no `Promise.all` inside a `withTenant` / `withSystem`
 * callback. Every query in that callback shares one transaction client, and
 * pg warns about a second query while one is in flight (pg 9 rejects it).
 * Run the queries one after another, or give each its own `withTenant`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..', 'src');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.d.ts') ? [p] : [];
  });
}

/** `Promise.all(` calls that sit inside an open withTenant/withSystem/$transaction call. */
function concurrentTxQueries(source: string): number[] {
  const lines: number[] = [];
  const opener = /(?:\bwithTenant|\bwithSystem|\$transaction)\(/g;
  const opens: number[] = [];
  for (let m = opener.exec(source); m; m = opener.exec(source)) opens.push(m.index + m[0].length);
  const all = /\bPromise\.all(?:Settled)?\(/g;
  for (let m = all.exec(source); m; m = all.exec(source)) {
    const inside = opens.some((start) => {
      if (start > m!.index) return false;
      let depth = 1;
      for (let i = start; i < m!.index; i++) {
        const c = source[i];
        if (c === '(') depth++;
        else if (c === ')' && --depth === 0) return false;
      }
      return true;
    });
    if (inside) lines.push(source.slice(0, m.index).split('\n').length);
  }
  return lines;
}

describe('no concurrent queries on one transaction', () => {
  it('the check catches Promise.all inside a withTenant callback', () => {
    const bad =
      'await prisma.withTenant(org, (tx) =>\n  Promise.all([tx.a.count(), tx.b.count()]),\n);';
    const good =
      'await Promise.all([\n  prisma.withTenant(org, (tx) => tx.a.count()),\n  prisma.withTenant(org, (tx) => tx.b.count()),\n]);';
    expect(concurrentTxQueries(bad)).toEqual([2]);
    expect(concurrentTxQueries(good)).toEqual([]);
    expect(
      concurrentTxQueries('prisma.$transaction(async (tx) => Promise.all([tx.a.count()]))'),
    ).toEqual([1]);
  });

  it('apps/api/src has none', () => {
    const found = tsFiles(SRC).flatMap((f) =>
      concurrentTxQueries(readFileSync(f, 'utf8')).map((line) => `${relative(SRC, f)}:${line}`),
    );
    expect(found).toEqual([]);
  });
});
