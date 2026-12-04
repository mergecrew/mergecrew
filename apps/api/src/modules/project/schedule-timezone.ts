/**
 * The timezone a new project's schedule runs in: the org's, when it is
 * a zone this runtime knows, else UTC.
 */
export function scheduleTimezone(orgTimezone: string | null | undefined): string {
  const tz = orgTimezone?.trim();
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}
