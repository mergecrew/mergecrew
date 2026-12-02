import { describe, expect, it } from 'vitest';
import {
  agentsLabel,
  formatDuration,
  formatUsd,
  parseRunFilters,
  runListApiQuery,
  runTitleOrFallback,
  runsHref,
  spendNote,
  spendTiles,
} from '../src/lib/runs-list';

const summary = {
  runs: 66,
  byStatus: { done: 64, failed: 2 },
  withPr: 34,
  spentAllTimeUsd: 1234.5,
  spentThisMonthUsd: 99.999,
  monthStart: '2026-12-01T00:00:00.000Z',
};

describe('spendTiles', () => {
  it('labels what each number covers: the whole project, and the UTC month the cap counts', () => {
    expect(spendTiles(summary)).toEqual([
      { k: 'Spent, all time', v: '$1,234.50', n: 'All 66 runs' },
      { k: 'Spent this month', v: '$100.00', n: 'Since Dec 1 (UTC)' },
    ]);
    expect(spendNote(summary)).toMatch(/every run in this project, not just the runs listed below/);
    expect(spendNote(summary)).toMatch(/starts Dec 1 \(UTC\), the same window your org's monthly spend cap counts/);
  });

  it('does not depend on how many rows the page loaded', () => {
    // The tile is the API's project total, not a sum over `items`.
    expect(spendTiles({ ...summary, runs: 1 })[0]).toMatchObject({ v: '$1,234.50', n: 'All 1 run' });
  });
});

describe('formatUsd', () => {
  it('formats dollars and flags tiny amounts', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(12.3456)).toBe('$12.35');
    expect(formatUsd(null)).toBe('—');
  });
});

describe('formatDuration', () => {
  it('reads like a person would say it', () => {
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(5 * 60_000 + 12_000)).toBe('5m 12s');
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000)).toBe('2h 5m');
    expect(formatDuration(null)).toBe('—');
  });
});

describe('agentsLabel', () => {
  it('lists agents in order with repeat counts', () => {
    expect(
      agentsLabel([
        { name: 'Planner', steps: 1 },
        { name: 'Coder', steps: 3 },
        { name: 'Reviewer', steps: 2 },
      ]),
    ).toBe('Planner · Coder ×3 · Reviewer ×2');
    expect(agentsLabel([])).toBeNull();
  });
});

describe('filters', () => {
  it('parses known filters and drops unknown values', () => {
    expect(parseRunFilters({ status: 'failed', pr: 'yes', q: ' login ', page: '2' })).toEqual({
      status: 'failed',
      pr: 'yes',
      q: 'login',
      page: 2,
    });
    expect(parseRunFilters({ status: 'bogus', pr: 'maybe', page: '-3' })).toEqual({
      status: null,
      pr: null,
      q: null,
      page: 1,
    });
  });

  it('builds the API query and page links, resetting to page 1 when a filter changes', () => {
    const f = parseRunFilters({ status: 'done', pr: 'no', q: '#31', page: '3' });
    expect(runListApiQuery(f, 30)).toBe('limit=30&page=3&status=done&hasPr=false&q=%2331');
    expect(runsHref('/runs', f, { page: 4 })).toBe('/runs?q=%2331&status=done&pr=no&page=4');
    expect(runsHref('/runs', f, { status: null })).toBe('/runs?q=%2331&pr=no');
  });
});

describe('runTitleOrFallback', () => {
  it('says plainly when a run has no recorded task', () => {
    expect(runTitleOrFallback({ title: 'Add dark mode', trigger: 'manual' })).toBe('Add dark mode');
    expect(runTitleOrFallback({ title: null, trigger: 'scheduled' })).toBe('Scheduled run (no task recorded)');
  });
});
