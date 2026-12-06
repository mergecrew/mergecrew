/** Small formatters for the Live page (#957). Pure; no React. */
import { CronExpressionParser } from 'cron-parser';
import type { LiveSnapshot } from './types';

export function usd(n: number): string {
  if (!Number.isFinite(n)) return '$0.00';
  return `$${n.toFixed(2)}`;
}

/** "42s", "3m 05s", "1h 12m". */
export function elapsed(fromIso: string | null, nowMs: number): string {
  if (!fromIso) return '—';
  return duration(nowMs - new Date(fromIso).getTime());
}

/** A length of time in the same "42s" / "3m 05s" / "1h 12m" form. */
export function duration(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

/** "in 47m", "in 3h 10m", "in 2d". */
export function until(iso: string, nowMs: number): string {
  const ms = new Date(iso).getTime() - nowMs;
  if (ms <= 60_000) return 'any moment now';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `in ${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `in ${Math.round(h / 24)}d`;
}

/**
 * When the schedule fires next: the stored `nextFireAt` when it's still
 * ahead, else computed from the cron in the schedule's time zone. Null
 * when the schedule is off or the cron can't be read.
 */
export function nextScheduledRun(schedule: LiveSnapshot['schedule'], now: Date): Date | null {
  if (!schedule || !schedule.enabled) return null;
  if (schedule.nextFireAt) {
    const d = new Date(schedule.nextFireAt);
    if (d.getTime() > now.getTime()) return d;
  }
  try {
    return CronExpressionParser.parse(schedule.cron, { tz: schedule.timezone, currentDate: now })
      .next()
      .toDate();
  } catch {
    return null;
  }
}
