import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  formatUsd,
  parseInline,
  parseMarkdownLite,
  plural,
  prFileUrl,
  statusView,
  OPEN_CHANGESET_STATUSES,
  countChangesets,
} from '../src/lib/changeset-view';

describe('countChangesets', () => {
  const rows = [
    { id: 'a', status: 'pr_open', updatedAt: '', displayStatus: 'in_review' },
    { id: 'b', status: 'promoted', updatedAt: '', displayStatus: 'shipped' },
  ];

  it("uses the API's counts over every changeset when it sends them", () => {
    const res = { items: rows, total: 53, counts: { in_review: 7, ci_failing: 2, merged: 40 } };
    expect(countChangesets(res, rows, OPEN_CHANGESET_STATUSES)).toBe(9);
    expect(countChangesets(res, rows, ['merged', 'shipped'])).toBe(40);
  });

  it('falls back to the rows at hand for an API without counts', () => {
    expect(countChangesets({ items: rows }, rows, OPEN_CHANGESET_STATUSES)).toBe(1);
    expect(countChangesets(null, rows, ['shipped'])).toBe(1);
  });
});

describe('statusView', () => {
  it('uses the API display status with a plain label and explanation', () => {
    const v = statusView({ displayStatus: 'ci_failing', status: 'pr_open', prNumber: 3 });
    expect(v).toMatchObject({ key: 'ci_failing', label: 'CI failing', tone: 'danger' });
    expect(v.explain).toMatch(/CI checks are failing/);
  });

  it('falls back to the stored status for an older API', () => {
    expect(statusView({ status: 'promoted' }).key).toBe('shipped');
    expect(statusView({ status: 'dev_deployed', prNumber: 4 }).key).toBe('in_review');
    expect(statusView({ status: 'building' }).key).toBe('in_progress');
    expect(statusView({ displayStatus: 'nonsense', status: 'blocked' }).key).toBe('blocked');
  });
});

describe('formatting', () => {
  it('formats money and hides zero', () => {
    expect(formatUsd(3.444)).toBe('$3.44');
    expect(formatUsd('0.004')).toBe('<$0.01');
    expect(formatUsd(0)).toBeNull();
    expect(formatUsd(null)).toBeNull();
  });

  it('pluralises', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(3, 'file')).toBe('3 files');
  });
});

describe('prFileUrl', () => {
  it('links to the file in the PR "Files changed" tab', () => {
    const hash = createHash('sha256').update('src/a.ts').digest('hex');
    expect(prFileUrl('https://github.com/acme/web/pull/35', 'src/a.ts')).toBe(
      `https://github.com/acme/web/pull/35/files#diff-${hash}`,
    );
  });

  it('refuses unsafe or non-PR URLs', () => {
    expect(prFileUrl('javascript:alert(1)', 'a')).toBeNull();
    expect(prFileUrl('https://evil.example/acme/web/pull/1', 'a')).toBeNull();
    expect(prFileUrl('https://github.com/acme/web', 'a')).toBeNull();
    expect(prFileUrl(null, 'a')).toBeNull();
  });
});

describe('parseMarkdownLite', () => {
  it('reads headings, nested bullets, code and paragraphs', () => {
    const blocks = parseMarkdownLite(
      '# Plan\n\nI read the code.\nIt is fine.\n\n## Files\n- `a.ts` (new)\n  1. **Cases.** one\n     continued\n\n```\nnpm test\n```',
    );
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'heading', 'item', 'item', 'code']);
    expect(blocks[1]).toEqual({ kind: 'paragraph', inline: [{ kind: 'text', text: 'I read the code. It is fine.' }] });
    expect(blocks[4]).toMatchObject({ kind: 'item', depth: 1, ordered: true });
    expect((blocks[4] as any).inline.at(-1)).toEqual({ kind: 'text', text: 'continued' });
    expect(blocks[5]).toEqual({ kind: 'code', text: 'npm test' });
  });

  it('keeps HTML as text and collapses links', () => {
    expect(parseInline('<img src=x onerror=alert(1)> [docs](https://x)')).toEqual([
      { kind: 'text', text: '<img src=x onerror=alert(1)> ' },
      { kind: 'text', text: 'docs' },
    ]);
  });
});
