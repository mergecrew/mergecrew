// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { UnifiedDiffText } from '../src/components/unified-diff';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(text: string): HTMLElement[] {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<UnifiedDiffText text={text} />));
  return Array.from(host.querySelectorAll<HTMLElement>('[data-kind]'));
}

describe('UnifiedDiffText', () => {
  it('renders one row per line with its kind, colour and marker', () => {
    const rows = render(
      ['--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' ctx', '-old', '+new'].join('\n'),
    );
    expect(rows.map((r) => r.dataset.kind)).toEqual([
      'file-header',
      'file-header',
      'hunk',
      'context',
      'del',
      'add',
    ]);
    // Markers stay in the text so the change is not signalled by colour alone.
    expect(rows.map((r) => r.textContent)).toEqual([
      '--- a/f',
      '+++ b/f',
      '@@ -1,2 +1,2 @@',
      ' ctx',
      '-old',
      '+new',
    ]);
    expect(rows[4]!.className).toContain('bg-energy-soft');
    expect(rows[5]!.className).toContain('bg-positive-soft');
    expect(rows[2]!.className).toContain('bg-accent-tint');
    expect(rows[0]!.className).not.toMatch(/\bbg-/);
    expect(rows[3]!.className).not.toMatch(/\bbg-/);
    // Long lines keep their whitespace and scroll instead of wrapping.
    for (const r of rows) expect(r.className).toContain('whitespace-pre');
  });
});
