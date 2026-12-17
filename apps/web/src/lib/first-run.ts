/**
 * What to expect from the first run, shown on the wizard's first-task
 * card before "Save and run". Built from the project's real settings
 * (the lifecycle's run cap and agents, the schedule), never from numbers
 * copied into the UI. Pure, so it's unit-tested.
 */

export interface FirstRunFacts {
  /** Every agent step returns canned output (MERGECREW_DEMO_MODE=1). */
  demoMode: boolean;
  /**
   * The whole-run spend cap of the lifecycle's `default` budget profile,
   * the one a task without a `[tag]` runs under. Null when it sets none.
   */
  runCapUsd: number | null;
  /** How many agents the project's lifecycle defines; null when unknown. */
  agentCount: number | null;
  /** The lifecycle's name, e.g. the stock template it came from. */
  lifecycleName?: string | null;
  schedule: { cron: string; timezone: string; enabled: boolean } | null;
}

function usd(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

/** "weekdays at 08:00", "every day at 17:30", else the cron itself. */
export function describeCron(cron: string): string {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(cron.trim());
  if (!m) return `on the cron schedule “${cron.trim()}”`;
  const minute = Number(m[1]);
  const hour = Number(m[2]);
  if (minute > 59 || hour > 23) return `on the cron schedule “${cron.trim()}”`;
  const at = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return m[3] === '1-5' ? `weekdays at ${at}` : `every day at ${at}`;
}

/** Short, factual lines, in the order they're shown. */
export function firstRunNotes(f: FirstRunFacts): string[] {
  const notes: string[] = [];
  if (f.demoMode) {
    notes.push(
      'Demo mode is on: this run returns canned agent output. It costs nothing and opens no pull request.',
    );
  } else if (f.runCapUsd !== null) {
    notes.push(
      `A run stops when it has spent ${usd(f.runCapUsd)}, the per-run cap in the project's lifecycle.`,
    );
  } else {
    notes.push(
      "The project's lifecycle sets no per-run cap; the org's monthly spend limit still applies.",
    );
  }
  if (f.agentCount !== null && f.agentCount > 1) {
    const which = f.lifecycleName ? ` (${f.lifecycleName})` : '';
    notes.push(
      `The lifecycle${which} has ${f.agentCount} agents, and one run can call several of them in turn.`,
    );
  }
  if (f.schedule?.enabled) {
    notes.push(
      `The schedule is already on: runs also start ${describeCron(f.schedule.cron)} (${f.schedule.timezone}). Change it under Project settings → Schedule.`,
    );
  } else if (f.schedule) {
    notes.push('The schedule is off, so runs start only when you start them.');
  }
  return notes;
}
