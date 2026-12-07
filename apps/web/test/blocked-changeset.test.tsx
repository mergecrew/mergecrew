// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlockedChangesetPanel } from '../src/components/blocked-changeset';
import {
  blockedActions,
  blockedView,
  describeLimitChange,
  blockedPatchDownloadHref,
  guardrailSettingsHref,
  raisedLimits,
  type BlockedPatch,
  type BlockedReason,
} from '../src/lib/blocked-changeset';
import { highlightHashTarget, HASH_HIGHLIGHT_CLASSES } from '../src/lib/hash-highlight';
import { statusView } from '../src/lib/changeset-view';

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
  vi.useRealTimers();
});

function render(el: React.ReactElement): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}

const DENIED: BlockedReason = {
  kind: 'blast_radius',
  filesChanged: 2,
  linesChanged: 12,
  maxFilesChanged: 25,
  maxLinesChanged: 1000,
  filesOverLimit: false,
  linesOverLimit: false,
  deniedHits: [{ path: '.github/workflows/ci.yml', glob: '.github/workflows/**' }],
  patchKept: true,
};

const OLD_SIZE: BlockedReason = {
  kind: 'blast_radius',
  filesChanged: 31,
  linesChanged: 1730,
  maxFilesChanged: 25,
  maxLinesChanged: 1000,
  filesOverLimit: true,
  linesOverLimit: true,
  deniedHits: [],
};

const PATCH: BlockedPatch = {
  kept: true,
  missingReason: null,
  deniedHits: DENIED.deniedHits!,
  files: [
    {
      path: '.github/workflows/ci.yml',
      oldPath: null,
      status: 'modified',
      additions: 2,
      deletions: 1,
      binary: false,
      deniedGlob: '.github/workflows/**',
      secret: false,
    },
    {
      path: 'src/a.ts',
      oldPath: null,
      status: 'added',
      additions: 3,
      deletions: 0,
      binary: false,
      deniedGlob: null,
      secret: false,
    },
  ],
  patch: 'diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+x\n',
  truncated: false,
  openPrBlockedReason: null,
};

describe('blockedView', () => {
  it('explains a denied-path block and points at the deny-list', () => {
    const v = blockedView(DENIED);
    expect(v.kind).toBe('denied_path');
    expect(v.headline).toMatch(/files agents are not allowed to change/);
    expect(v.settingsAnchor).toBe('blast-radius-denied-paths');
    expect(v.deniedHits).toEqual(DENIED.deniedHits);
  });

  it('explains an old size block and points at the limits', () => {
    const v = blockedView(OLD_SIZE);
    expect(v.kind).toBe('size');
    expect(v.why[0]).toMatch(/31 files \(the limit is 25\) and 1730 lines \(the limit is 1000\)/);
    expect(v.settingsAnchor).toBe('blast-radius-limits');
  });

  it('handles secret-scan blocks and missing reasons', () => {
    expect(blockedView({ kind: 'outbound_secret', kinds: ['aws_key'] }).kind).toBe('secret');
    expect(blockedView(null).kind).toBe('other');
  });
});

describe('raisedLimits', () => {
  it('rounds up to the next 500 lines and 5 files', () => {
    const l = raisedLimits(OLD_SIZE)!;
    expect(l).toEqual({
      maxFilesChanged: { from: 25, to: 35 },
      maxLinesChanged: { from: 1000, to: 2000 },
    });
    expect(describeLimitChange(l)).toEqual(['Files: 25 → 35', 'Lines: 1000 → 2000']);
  });

  it("starts from the project's limits today and skips what already fits", () => {
    expect(raisedLimits(OLD_SIZE, { maxFilesChanged: 40, maxLinesChanged: 1200 })).toEqual({
      maxLinesChanged: { from: 1200, to: 2000 },
    });
    expect(raisedLimits(OLD_SIZE, { maxFilesChanged: 40, maxLinesChanged: 3000 })).toBeNull();
  });

  it('keeps an exact fit and ignores denied-path blocks', () => {
    expect(raisedLimits({ ...OLD_SIZE, linesChanged: 1500, filesOverLimit: false })).toEqual({
      maxLinesChanged: { from: 1000, to: 1500 },
    });
    expect(raisedLimits(DENIED)).toBeNull();
  });
});

describe('blockedActions', () => {
  const base = { isAdmin: true, dismissed: false, hasTask: true, patch: PATCH };

  it('offers the full set to an admin on a denied-path block with a kept patch', () => {
    expect(blockedActions({ ...base, reason: DENIED })).toEqual([
      'open_pr',
      'download_patch',
      'run_again',
      'dismiss',
      'open_settings',
    ]);
  });

  it('only offers run again and dismiss when the diff was not kept', () => {
    const notKept = {
      ...PATCH,
      kept: false,
      missingReason: 'not_kept' as const,
      files: [],
      openPrBlockedReason: 'x',
    };
    expect(
      blockedActions({ ...base, reason: { ...DENIED, patchKept: false }, patch: notKept }),
    ).toEqual(['run_again', 'dismiss', 'open_settings']);
  });

  it('never offers the PR when the API refuses it (secret files), but still the download', () => {
    const refused = { ...PATCH, openPrBlockedReason: 'It changes secret files' };
    const actions = blockedActions({ ...base, reason: DENIED, patch: refused });
    expect(actions).not.toContain('open_pr');
    expect(actions).toContain('download_patch');
  });

  it('offers raising the limit on an old size block', () => {
    expect(blockedActions({ ...base, reason: OLD_SIZE, patch: null })).toEqual([
      'raise_limit',
      'run_again',
      'dismiss',
      'open_settings',
    ]);
    expect(
      blockedActions({
        ...base,
        reason: OLD_SIZE,
        patch: null,
        currentLimits: { maxFilesChanged: 50, maxLinesChanged: 5000 },
      }),
    ).not.toContain('raise_limit');
  });

  it('offers nothing to non-admins or once dismissed, and no run again without a task', () => {
    expect(blockedActions({ ...base, reason: DENIED, isAdmin: false })).toEqual([]);
    expect(blockedActions({ ...base, reason: DENIED, isAdmin: false })).not.toContain(
      'download_patch',
    );
    expect(blockedActions({ ...base, reason: DENIED, dismissed: true })).toEqual([]);
    expect(blockedActions({ ...base, reason: DENIED, hasTask: false })).not.toContain('run_again');
  });
});

describe('guardrailSettingsHref', () => {
  it('links to the field on the project settings page', () => {
    expect(guardrailSettingsHref('acme', 'web', 'blast-radius-denied-paths')).toBe(
      '/orgs/acme/projects/web/settings#blast-radius-denied-paths',
    );
  });

  it('downloads the patch through the API proxy', () => {
    expect(blockedPatchDownloadHref('acme', 'web', 'cs-1')).toBe(
      '/api/v1/orgs/acme/projects/web/changesets/cs-1/blocked/patch/download',
    );
  });
});

describe('BlockedChangesetPanel', () => {
  it('shows an admin the denied hits, the kept files and the diff', () => {
    const el = render(
      <BlockedChangesetPanel
        view={blockedView(DENIED)}
        patch={PATCH}
        isAdmin
        dismissed={false}
        actions={<button>act</button>}
      />,
    );
    const hits = el.querySelector('[data-testid="denied-hits"]')!;
    expect(hits.textContent).toContain('.github/workflows/ci.yml');
    expect(hits.textContent).toContain('.github/workflows/**');
    const kept = el.querySelector('[data-testid="kept-diff"]')!;
    expect(kept.textContent).toContain('denied by .github/workflows/**');
    expect(kept.textContent).toContain('src/a.ts');
    expect(kept.querySelectorAll('[data-kind]').length).toBeGreaterThan(0);
    expect(el.textContent).toContain('edit the deny-list');
    expect(el.querySelector('button')?.textContent).toBe('act');
  });

  it("says when the diff wasn't kept (older blocks)", () => {
    const notKept: BlockedPatch = {
      ...PATCH,
      kept: false,
      missingReason: 'not_kept',
      files: [],
      patch: '',
    };
    const el = render(
      <BlockedChangesetPanel
        view={blockedView({ ...DENIED, patchKept: false })}
        patch={notKept}
        isAdmin
        dismissed={false}
      />,
    );
    expect(el.querySelector('[data-testid="diff-not-kept"]')?.textContent).toMatch(/wasn't kept/);
    expect(el.querySelector('[data-testid="kept-diff"]')).toBeNull();
  });

  it('shows why the PR cannot be opened', () => {
    const el = render(
      <BlockedChangesetPanel
        view={blockedView(DENIED)}
        patch={{ ...PATCH, openPrBlockedReason: 'It changes secret files (.env).' }}
        isAdmin
        dismissed={false}
      />,
    );
    expect(el.querySelector('[data-testid="open-pr-refused"]')?.textContent).toContain(
      'secret files',
    );
  });

  it('tells non-admins an admin can act, without the diff', () => {
    const el = render(
      <BlockedChangesetPanel
        view={blockedView(DENIED)}
        patch={null}
        isAdmin={false}
        dismissed={false}
      />,
    );
    expect(el.querySelector('[data-testid="blocked-not-admin"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="kept-diff"]')).toBeNull();
    expect(el.textContent).toContain('Admins can look at it here');
  });

  it('reads as handled once dismissed', () => {
    const el = render(
      <BlockedChangesetPanel view={blockedView(DENIED)} patch={null} isAdmin dismissed />,
    );
    expect(el.textContent).toContain('(dismissed)');
    expect(el.textContent).toContain('nothing more to do');
  });
});

describe('statusView for a dismissed blocked change', () => {
  it('says Dismissed, not dropped from promotion', () => {
    const v = statusView({ displayStatus: 'dropped', status: 'blocked' });
    expect(v.label).toBe('Dismissed');
    expect(v.explain).not.toMatch(/revert/);
    expect(statusView({ displayStatus: 'dropped', status: 'dev_deployed' }).label).toBe('Dropped');
  });
});

describe('highlightHashTarget', () => {
  it('scrolls to and briefly highlights the element the fragment names', () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    el.id = 'blast-radius-denied-paths';
    el.scrollIntoView = vi.fn();
    document.body.appendChild(el);
    expect(highlightHashTarget(document, '#blast-radius-denied-paths')).toBe(el);
    expect(el.scrollIntoView).toHaveBeenCalled();
    expect(el.classList.contains(HASH_HIGHLIGHT_CLASSES[0]!)).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(el.classList.contains(HASH_HIGHLIGHT_CLASSES[0]!)).toBe(false);
    el.remove();
  });

  it('ignores empty or unknown fragments', () => {
    expect(highlightHashTarget(document, '')).toBeNull();
    expect(highlightHashTarget(document, '#nope')).toBeNull();
    expect(highlightHashTarget(document, '#%E0%A4%A')).toBeNull();
  });
});
