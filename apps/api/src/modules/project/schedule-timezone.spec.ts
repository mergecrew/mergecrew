import { scheduleTimezone } from './schedule-timezone';

describe('scheduleTimezone', () => {
  it("uses the org's timezone for a new project's schedule", () => {
    expect(scheduleTimezone('America/Sao_Paulo')).toBe('America/Sao_Paulo');
    expect(scheduleTimezone(' Europe/Berlin ')).toBe('Europe/Berlin');
  });

  it('falls back to UTC for an empty or unknown zone', () => {
    expect(scheduleTimezone(null)).toBe('UTC');
    expect(scheduleTimezone('')).toBe('UTC');
    expect(scheduleTimezone('Mars/Olympus_Mons')).toBe('UTC');
  });
});
