/**
 * Guard: `@RequireRole(...)` only does something when `RoleGuard` runs
 * for the route, and RoleGuard is not a global guard. Every controller
 * method that declares a role must be covered by `@UseGuards(RoleGuard)`
 * on the method or on its class. (A missing guard on
 * GitHubInstallationController made its operator check a no-op.)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../src');

function controllers(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) controllers(p, out);
    else if (name.endsWith('.controller.ts')) out.push(p);
  }
  return out;
}

/** Decorator lines directly above/around line i (contiguous `@...`). */
function decoratorBlock(lines: string[], i: number): string {
  let a = i;
  while (a > 0 && lines[a - 1]!.trim().startsWith('@')) a--;
  let b = i;
  while (b + 1 < lines.length && lines[b + 1]!.trim().startsWith('@')) b++;
  return lines.slice(a, b + 1).join('\n');
}

export function unguardedRoleDecorators(source: string): number[] {
  const lines = source.split('\n');
  const bad: number[] = [];
  // Class-level decorator blocks that include RoleGuard, keyed by class start line.
  const classGuarded: Array<{ line: number; guarded: boolean }> = [];
  lines.forEach((l, i) => {
    if (/^export class \w+/.test(l)) {
      classGuarded.push({ line: i, guarded: /UseGuards\([^)]*RoleGuard/.test(decoratorBlock(lines, i - 1)) });
    }
  });
  lines.forEach((l, i) => {
    if (!l.includes('@RequireRole(')) return;
    const owner = [...classGuarded].reverse().find((c) => c.line < i) ?? classGuarded.find((c) => c.line > i);
    if (owner?.guarded) return;
    if (/UseGuards\([^)]*RoleGuard/.test(decoratorBlock(lines, i))) return;
    bad.push(i + 1);
  });
  return bad;
}

describe('RoleGuard coverage', () => {
  const files = controllers(SRC);

  it('finds the controllers', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('every @RequireRole route runs RoleGuard', () => {
    const offenders = files.flatMap((f) =>
      unguardedRoleDecorators(readFileSync(f, 'utf8')).map((line) => `${path.relative(SRC, f)}:${line}`),
    );
    expect(offenders).toEqual([]);
  });

  it('flags a role decorator without a guard', () => {
    const src = [
      "@Controller('x')",
      'export class X {',
      "  @Post('a')",
      "  @RequireRole('operator')",
      '  a() {}',
      "  @Post('b')",
      '  @UseGuards(RoleGuard)',
      "  @RequireRole('operator')",
      '  b() {}',
      '}',
    ].join('\n');
    expect(unguardedRoleDecorators(src)).toEqual([4]);
    expect(unguardedRoleDecorators(src.replace("@Controller('x')", "@Controller('x')\n@UseGuards(RoleGuard)"))).toEqual([]);
  });
});
