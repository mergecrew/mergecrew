import { describe, expect, it } from 'vitest';
import { formatTimestamp, formatUtc } from '../src/components/local-time';

// ICU versions differ on whether "PM" follows a space or a narrow no-break space.
const fmt = (...args: Parameters<typeof formatTimestamp>) => formatTimestamp(...args).replace(/\s/g, ' ');

describe('formatTimestamp', () => {
  const at = '2026-12-01T13:27:04.000Z';

  it('names the zone, so a server-rendered UTC time is labelled', () => {
    expect(fmt(at, 'time', 'UTC', 'en-US')).toBe('1:27:04 PM UTC');
  });

  it("renders in the viewer's zone", () => {
    expect(fmt(at, 'time', 'America/Sao_Paulo', 'en-US')).toBe('10:27:04 AM GMT-3');
    expect(fmt(at, 'datetime', 'America/Sao_Paulo', 'en-US')).toBe('Dec 1, 2026, 10:27 AM GMT-3');
  });

  it('renders a runtime-independent UTC label before mount', () => {
    expect(formatUtc(at)).toBe('13:27:04 UTC');
    expect(formatUtc(at, 'datetime')).toBe('2026-12-01 13:27 UTC');
  });

  it('shows a dash for an unparseable value', () => {
    expect(fmt('not a date')).toBe('—');
  });
});
