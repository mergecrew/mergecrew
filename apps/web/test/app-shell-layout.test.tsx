// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ usePathname: () => '/orgs/acme/projects/web/settings' }));

import { AppShell } from '../src/components/shell/app-shell';
import { Section, SettingsLayout } from '../src/components/shell/settings-layout';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
  vi.restoreAllMocks();
});

const NAV = [
  {
    label: 'Setup',
    items: [
      { id: 'general', label: 'General' },
      { id: 'repository', label: 'Repository' },
    ],
  },
];

describe('AppShell', () => {
  it('makes <main> the scroll container and the containing block for absolute descendants', () => {
    // A height-capped shell whose <main> scrolls on its own. If <main> isn't
    // positioned, an absolutely positioned descendant without a positioned
    // ancestor (e.g. an `sr-only` legend far down a long page) is laid out
    // against the viewport, escapes <main>'s overflow clip and makes the
    // window scroll too, past the end of the shell.
    const el = render(
      <AppShell topbar={<div />} sidebar={<nav />}>
        <legend className="sr-only">Far down the page</legend>
      </AppShell>,
    );
    const main = el.querySelector('main')!;
    expect(main.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['relative', 'overflow-y-auto']),
    );
    expect(el.firstElementChild!.className).toContain('h-screen');
  });
});

describe('SettingsLayout scroll-spy', () => {
  it('follows scrolling inside the shell, not only window scroll', () => {
    const el = render(
      <main>
        <SettingsLayout nav={NAV}>
          <Section id="general" title="General">
            <p>a</p>
          </Section>
          <Section id="repository" title="Repository">
            <p>b</p>
          </Section>
        </SettingsLayout>
      </main>,
    );
    const active = () => el.querySelector('nav a.text-accent-deep')?.textContent;
    expect(active()).toBe('General');

    // Pretend <main> scrolled so the Repository section sits at the anchor.
    const tops: Record<string, number> = { general: -600, repository: 40 };
    for (const id of Object.keys(tops)) {
      vi.spyOn(document.getElementById(id)!, 'getBoundingClientRect').mockReturnValue({
        top: tops[id]!,
        height: 500,
      } as DOMRect);
    }
    // Element scroll events don't bubble; the spy must still hear them.
    act(() => {
      el.querySelector('main')!.dispatchEvent(new Event('scroll', { bubbles: false }));
    });
    expect(active()).toBe('Repository');
  });
});
