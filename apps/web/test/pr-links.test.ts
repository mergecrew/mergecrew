import { describe, expect, it } from 'vitest';
import { prLinkFor, safeVcsUrl, timelinePrLinkFor } from '../src/lib/pr-links';

describe('safeVcsUrl', () => {
  it('accepts https GitHub PR URLs', () => {
    expect(safeVcsUrl('https://github.com/thiagotigaz/claudedvan/pull/2')).toBe(
      'https://github.com/thiagotigaz/claudedvan/pull/2',
    );
    expect(safeVcsUrl('  https://GitHub.com/a/b/pull/3 ')).toBe('https://github.com/a/b/pull/3');
  });

  it('rejects non-https schemes', () => {
    expect(safeVcsUrl('javascript:alert(1)')).toBeNull();
    expect(safeVcsUrl('JaVaScRiPt:alert(1)//github.com')).toBeNull();
    expect(safeVcsUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeVcsUrl('http://github.com/a/b/pull/1')).toBeNull();
    expect(safeVcsUrl('//github.com/a/b/pull/1')).toBeNull();
  });

  it('rejects other hosts and look-alikes', () => {
    expect(safeVcsUrl('https://evil.example/a/b/pull/1')).toBeNull();
    expect(safeVcsUrl('https://github.com.evil.example/a/b/pull/1')).toBeNull();
    expect(safeVcsUrl('https://evilgithub.com/a/b/pull/1')).toBeNull();
    expect(safeVcsUrl('https://github.com@evil.example/a')).toBeNull();
    expect(safeVcsUrl('https://user:pw@github.com/a/b/pull/1')).toBeNull();
  });

  it('accepts a configured VCS host', () => {
    expect(safeVcsUrl('https://git.acme.internal/a/b/pull/1', ['git.acme.internal'])).toBe(
      'https://git.acme.internal/a/b/pull/1',
    );
    expect(safeVcsUrl('https://github.com/a/b/pull/1', ['git.acme.internal'])).toBeNull();
  });

  it('rejects empty and non-string values', () => {
    expect(safeVcsUrl(null)).toBeNull();
    expect(safeVcsUrl(undefined)).toBeNull();
    expect(safeVcsUrl('')).toBeNull();
    expect(safeVcsUrl(42)).toBeNull();
    expect(safeVcsUrl('not a url')).toBeNull();
  });
});

describe('prLinkFor', () => {
  it('labels with the stored PR number', () => {
    expect(prLinkFor('https://github.com/o/r/pull/2', 2)).toEqual({
      href: 'https://github.com/o/r/pull/2',
      label: 'PR #2',
      number: 2,
    });
  });

  it('falls back to the number in the URL', () => {
    expect(prLinkFor('https://github.com/o/r/pull/17', null)?.label).toBe('PR #17');
    expect(prLinkFor('https://github.com/o/r/pull/17/files')?.number).toBe(17);
  });

  it('labels plain "PR" when no number is known', () => {
    expect(prLinkFor('https://github.com/o/r/compare/main...x')?.label).toBe('PR');
  });

  it('returns null when the URL is unsafe or missing', () => {
    expect(prLinkFor('javascript:alert(1)', 2)).toBeNull();
    expect(prLinkFor(null, 2)).toBeNull();
  });
});

describe('timelinePrLinkFor', () => {
  it('links CHANGESET_OPENED and CHANGESET_REVIEW_POSTED to the PR', () => {
    const payload = { prNumber: 2, prUrl: 'https://github.com/o/r/pull/2', branch: 'mergecrew/x' };
    expect(timelinePrLinkFor({ type: 'CHANGESET_OPENED', payload })).toEqual({
      href: 'https://github.com/o/r/pull/2',
      label: 'PR #2 ↗',
    });
    expect(timelinePrLinkFor({ type: 'CHANGESET_REVIEW_POSTED', payload })?.href).toBe(
      'https://github.com/o/r/pull/2',
    );
  });

  it('ignores other events and unsafe URLs', () => {
    expect(
      timelinePrLinkFor({ type: 'AGENT_TOOL_CALL', payload: { prUrl: 'https://github.com/o/r/pull/2' } }),
    ).toBeNull();
    expect(
      timelinePrLinkFor({ type: 'CHANGESET_OPENED', payload: { prUrl: 'javascript:alert(1)' } }),
    ).toBeNull();
    expect(timelinePrLinkFor({ type: 'CHANGESET_OPENED' })).toBeNull();
  });
});
