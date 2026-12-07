import { describe, expect, it } from 'vitest';
import {
  approvalInboxHref,
  approvalLabel,
  approvalPrLink,
  severityFromReason,
  severityGlyph,
} from '../src/lib/approvals';

describe('approvalLabel', () => {
  it('names the risk score and its threshold', () => {
    expect(approvalLabel('risk_score_high', { score: 52, threshold: 50 })).toBe(
      'Risk score 52 over 50',
    );
    expect(approvalLabel('risk_score_high', { score: 52.26, threshold: 50 })).toBe(
      'Risk score 52.3 over 50',
    );
    expect(approvalLabel('risk_score_high', {})).toBe('Risk score over the limit');
  });

  it('names the size limit a change went over', () => {
    expect(
      approvalLabel('blast_radius', {
        filesChanged: 12,
        linesChanged: 1205,
        maxFilesChanged: 30,
        maxLinesChanged: 1000,
      }),
    ).toBe('Change over the size limit: 1,205 lines (limit 1,000)');
    expect(
      approvalLabel('blast_radius', {
        filesChanged: 41,
        linesChanged: 1205,
        maxFilesChanged: 30,
        maxLinesChanged: 1000,
      }),
    ).toBe('Change over the size limit: 1,205 lines (limit 1,000), 41 files (limit 30)');
    expect(approvalLabel('blast_radius', null)).toBe('Change over the size limit');
  });

  it('names run-time gates', () => {
    expect(approvalLabel('sensitive_path', { detail: 'x' })).toBe('Gate: sensitive path');
    expect(approvalLabel('production_promote', {})).toBe('Gate: production promote');
    expect(approvalLabel('review_required', {})).toBe('Review required');
  });

  it('names unfinished work held for approval', () => {
    expect(approvalLabel('unfinished', { saves: 1 })).toBe('Unfinished work: ran out of turns');
    expect(approvalLabel('unfinished', { saves: 2 })).toBe(
      'Unfinished work: ran out of turns in 2 runs',
    );
    expect(severityFromReason('unfinished')).toBe('med');
    expect(severityGlyph('unfinished')).toBe('U');
  });

  it('falls back to the reason in words', () => {
    expect(approvalLabel('some_new_reason', {})).toBe('Some new reason');
    expect(approvalLabel('', {})).toBe('Approval');
  });
});

describe('severity', () => {
  it('keeps the inbox mapping', () => {
    expect(severityFromReason('risk_score_high')).toBe('high');
    expect(severityFromReason('blast_radius')).toBe('high');
    expect(severityFromReason('review_required')).toBe('med');
    expect(severityFromReason('sensitive_path')).toBe('low');
    expect(severityGlyph('risk_score_high')).toBe('R');
    expect(severityGlyph('blast_radius')).toBe('B');
    expect(severityGlyph('sensitive_path')).toBe('S');
  });
});

describe('approvalPrLink', () => {
  it("prefers the changeset's pull request", () => {
    expect(
      approvalPrLink({
        id: 'a',
        reason: 'risk_score_high',
        details: { prUrl: 'https://github.com/o/r/pull/1', prNumber: 1 },
        changeset: { prUrl: 'https://github.com/o/r/pull/2', prNumber: 2 },
      }),
    ).toEqual({ href: 'https://github.com/o/r/pull/2', label: 'PR #2', number: 2 });
  });

  it('falls back to the pull request in the details', () => {
    expect(
      approvalPrLink({
        id: 'a',
        reason: 'blast_radius',
        details: { prUrl: 'https://github.com/o/r/pull/7', prNumber: 7 },
        changeset: { prUrl: null },
      })?.label,
    ).toBe('PR #7');
  });

  it('drops unsafe or missing URLs', () => {
    expect(
      approvalPrLink({ id: 'a', reason: 'x', details: { prUrl: 'javascript:alert(1)' } }),
    ).toBeNull();
    expect(approvalPrLink({ id: 'a', reason: 'x' })).toBeNull();
  });
});

describe('approvalInboxHref', () => {
  it('links to the approval in the inbox', () => {
    expect(approvalInboxHref('acme', 'abc')).toBe('/orgs/acme/inbox#approval-abc');
  });
});
