import { describe, expect, it } from 'vitest';
import { computeRiskScore, isTestOrDocPath } from '../src/risk-score.js';

const f = (path: string, additions: number, deletions = 0) => ({ path, additions, deletions });

describe('computeRiskScore', () => {
  it('scores code lines at 0.1 and files at 1', () => {
    const r = computeRiskScore({ files: [f('src/a.ts', 100), f('src/b.ts', 50, 50)] }, []);
    expect(r).toMatchObject({ filesChanged: 2, linesChanged: 200, testAndDocLines: 0 });
    expect(r.score).toBeCloseTo(2 + 20);
  });

  it('weights test and doc lines at a quarter', () => {
    const r = computeRiskScore(
      {
        files: [
          f('src/store.ts', 361),
          f('src/store.test.ts', 467),
          f('docs/standards/wiring.md', 89),
        ],
      },
      [],
    );
    expect(r.testAndDocLines).toBe(556);
    expect(r.score).toBeCloseTo(3 + 36.1 + 556 * 0.025);
  });

  it('still adds 10 per sensitive file', () => {
    const r = computeRiskScore({ files: [f('src/auth/x.ts', 10)] }, ['**/auth/**']);
    expect(r.score).toBeCloseTo(1 + 1 + 10);
  });
});

describe('isTestOrDocPath', () => {
  it.each([
    'src/a.test.ts',
    'apps/web/test/x.tsx',
    'pkg/foo_test.go',
    'tests/test_bar.py',
    'docs/guide.md',
    'README.md',
    'src/__tests__/y.js',
  ])('%s is a test or doc', (p) => expect(isTestOrDocPath(p)).toBe(true));

  it.each(['src/a.ts', 'src/testing-utils.ts', 'data/catalog.csv', 'src/docsLink.tsx'])(
    '%s is code',
    (p) => expect(isTestOrDocPath(p)).toBe(false),
  );
});
