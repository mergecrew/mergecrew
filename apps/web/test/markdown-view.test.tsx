// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MarkdownFormatted, MarkdownView } from '../src/components/markdown-view';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Node's own (flag-gated) localStorage shadows jsdom's; use jsdom's.
  const dom = (globalThis as unknown as { jsdom?: { window: Window } }).jsdom;
  if (dom) {
    Object.defineProperty(globalThis, 'localStorage', {
      value: dom.window.localStorage,
      configurable: true,
    });
  }
});

let root: Root | null = null;
let host: HTMLElement | null = null;

function render(ui: React.ReactNode): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(ui));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const PLAN = [
  '# Plan',
  '',
  '| File | Change |',
  '| --- | --- |',
  '| `src/a.ts` | add guard |',
  '',
  '```ts',
  'const x = 1;',
  '```',
  '',
  '- [x] done',
  '- [ ] todo',
].join('\n');

describe('MarkdownFormatted', () => {
  it('renders GitHub tables, fenced code and task lists', () => {
    const el = render(<MarkdownFormatted text={PLAN} />);
    expect(el.querySelector('table')).not.toBeNull();
    expect([...el.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['File', 'Change']);
    expect(el.querySelector('td code')?.textContent).toBe('src/a.ts');
    const pre = el.querySelector('pre');
    expect(pre?.querySelector('code')?.textContent).toBe('const x = 1;');
    expect(pre?.querySelector('code')?.className).toContain('language-ts');
    const boxes = [...el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    expect(boxes.every((b) => b.disabled)).toBe(true);
  });

  it('escapes raw HTML instead of rendering it', () => {
    const el = render(
      <MarkdownFormatted
        text={
          'Hello <script>alert(1)</script> <b onclick="x()">bold</b>\n\n<iframe src="https://x.test"></iframe>'
        }
      />,
    );
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('b')).toBeNull();
    expect(el.querySelector('iframe')).toBeNull();
    expect(el.querySelector('[onclick]')).toBeNull();
    expect(el.textContent).toContain('<script>alert(1)</script>');
    expect(el.textContent).toContain('<iframe src="https://x.test"></iframe>');
  });

  it('neutralises javascript: links and opens safe links in a new tab', () => {
    const el = render(
      <MarkdownFormatted
        text={
          '[bad](javascript:alert(1)) [bad2](JaVaScRiPt:alert(1)) [data](data:text/html,x) ' +
          '[rel](src/a.ts) [ok](https://example.com/x) <https://example.com/auto>'
        }
      />,
    );
    const links = [...el.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com/x',
      'https://example.com/auto',
    ]);
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    }
    expect(el.innerHTML.toLowerCase()).not.toContain('javascript:');
    expect(el.textContent).toContain('bad');
    expect(el.textContent).toContain('rel');
  });

  it('renders images as links, never as <img>', () => {
    const el = render(
      <MarkdownFormatted
        text={'![diagram](https://example.com/d.png) ![x](javascript:alert(1)) ![](/local.png)'}
      />,
    );
    expect(el.querySelector('img')).toBeNull();
    const links = [...el.querySelectorAll('a')];
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('https://example.com/d.png');
    expect(links[0]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(links[0]!.textContent).toContain('diagram');
    expect(el.innerHTML.toLowerCase()).not.toContain('javascript:');
  });
});

describe('MarkdownView', () => {
  const buttons = (el: HTMLElement) => {
    const [formatted, source] = [...el.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
    return { formatted: formatted!, source: source! };
  };

  it('defaults to Formatted and the toggle switches to the Markdown source and back', () => {
    const el = render(<MarkdownView text={PLAN} storageKey="t:toggle" />);
    const { formatted, source } = buttons(el);
    expect(formatted.textContent).toBe('Formatted');
    expect(source.textContent).toBe('Markdown');
    expect(formatted.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('table')).not.toBeNull();

    act(() => source.click());
    expect(source.getAttribute('aria-pressed')).toBe('true');
    expect(formatted.getAttribute('aria-pressed')).toBe('false');
    expect(el.querySelector('table')).toBeNull();
    const pre = el.querySelector('pre');
    expect(pre?.textContent).toBe(PLAN);
    expect(window.localStorage.getItem('t:toggle')).toBe('source');

    act(() => formatted.click());
    expect(el.querySelector('table')).not.toBeNull();
    expect(window.localStorage.getItem('t:toggle')).toBe('formatted');
  });

  it('starts from the remembered choice', () => {
    window.localStorage.setItem('t:remembered', 'source');
    const el = render(<MarkdownView text={PLAN} storageKey="t:remembered" />);
    expect(buttons(el).source.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('table')).toBeNull();
  });

  it('still toggles when storage throws', () => {
    vi.spyOn(Object.getPrototypeOf(window.localStorage), 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Object.getPrototypeOf(window.localStorage), 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const el = render(<MarkdownView text={PLAN} storageKey="t:blocked" />);
    expect(el.querySelector('table')).not.toBeNull();
    act(() => buttons(el).source.click());
    expect(el.querySelector('table')).toBeNull();
    expect(el.querySelector('pre')?.textContent).toBe(PLAN);
  });

  it('copies the Markdown source', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const el = render(<MarkdownView text={PLAN} storageKey="t:copy" />);
    const copy = el.querySelector<HTMLButtonElement>('button[aria-label="Copy Markdown source"]')!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(PLAN);
    expect(el.querySelector('[role="status"]')?.textContent).toBe('Copied');
  });
});
