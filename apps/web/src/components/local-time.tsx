'use client';

import { useEffect, useState } from 'react';

type Format = 'time' | 'datetime';

const OPTIONS: Record<Format, Intl.DateTimeFormatOptions> = {
  time: { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' },
  datetime: {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  },
};

/**
 * Format a timestamp. `timeZone` and `locale` undefined mean the runtime's
 * own (the viewer's, in the browser).
 */
export function formatTimestamp(
  value: string | Date,
  format: Format = 'time',
  timeZone?: string,
  locale?: string,
): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(locale, { ...OPTIONS[format], ...(timeZone ? { timeZone } : {}) });
}

/**
 * Runtime-independent UTC rendering ("13:27:04 UTC"), used before mount:
 * Node and the browser can disagree on ICU output (e.g. the space before
 * "PM"), which would be a hydration mismatch.
 */
export function formatUtc(value: string | Date, format: Format = 'time'): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return '—';
  const iso = d.toISOString();
  return format === 'time' ? `${iso.slice(11, 19)} UTC` : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * A timestamp in the viewer's time zone, with the zone named ("1:27:04 PM
 * GMT-3"). Server components render on a UTC host, so `toLocaleString()`
 * there shows UTC with no label. This renders labelled UTC on the server
 * and in the first client pass, so hydration matches, then switches to the
 * browser's zone and locale once mounted.
 */
export function LocalTime({
  value,
  format = 'time',
  className,
}: {
  value: string | Date;
  format?: Format;
  className?: string;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const d = typeof value === 'string' ? new Date(value) : value;
  const iso = Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  return (
    <time dateTime={iso} title={iso} className={className}>
      {mounted ? formatTimestamp(d, format) : formatUtc(d, format)}
    </time>
  );
}
