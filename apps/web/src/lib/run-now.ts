/**
 * The "Run now" dialog's pure parts: the options the API offers, the
 * request body built from the form, and the spend estimate shown before
 * starting. Kept free of React and the `@/` alias so they're unit-tested.
 */

export type RunNowOptions = {
  /** Why runs can't start right now (pause, runner, LLM, setup), or null. */
  blockedReason: string | null;
  /** Every reason runs can't start (the project's run readiness). */
  blockers?: Array<{ code: string; message: string }>;
  queued: Array<{ id: string; title: string; budgetTag: string | null; createdAt: string }>;
  budgetProfiles: Array<{ name: string; runUsd: number | null; runTokens: number | null }>;
  planOnly: { supported: boolean; agentKind: string | null };
  limits: { maxRuns: number; maxUsdCap: number; instructionMax: number };
};

export type RunNowForm = {
  mode: 'next' | 'pick';
  next: number;
  picked: string[];
  instruction: string;
  /** '' = the task's own profile (its [tag], else `default`). */
  budgetProfile: string;
  /** As typed; '' = no hard cap. */
  usdCap: string;
  planOnly: boolean;
};

export const EMPTY_RUN_NOW_FORM: RunNowForm = {
  mode: 'next',
  next: 1,
  picked: [],
  instruction: '',
  budgetProfile: '',
  usdCap: '',
  planOnly: false,
};

/** A typed USD amount, or null when empty or not a positive number. */
export function parseUsd(raw: string): number | null {
  const t = raw.trim().replace(/^\$/, '');
  if (!t) return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** How many runs the form starts (one per task; one when no task is queued but an instruction is). */
export function runCount(form: RunNowForm, queued: number): number {
  const tasks = form.mode === 'pick' ? form.picked.length : Math.min(Math.max(1, form.next), queued);
  if (tasks > 0) return tasks;
  return form.instruction.trim() ? 1 : 0;
}

/** The POST /runs body for the form. */
export function runNowBody(form: RunNowForm): Record<string, unknown> {
  const body: Record<string, unknown> =
    form.mode === 'pick' ? { intentIds: form.picked } : { next: Math.max(1, Math.trunc(form.next)) };
  if (form.instruction.trim()) body.instruction = form.instruction.trim();
  if (form.budgetProfile) body.budgetProfile = form.budgetProfile;
  const cap = parseUsd(form.usdCap);
  if (cap !== null) body.usdCap = cap;
  if (form.planOnly) body.planOnly = true;
  return body;
}

/** What's wrong with the form before it's sent, or null. */
export function runNowFormError(form: RunNowForm, opts: RunNowOptions): string | null {
  if (opts.blockedReason) return opts.blockedReason;
  if (form.mode === 'pick' && form.picked.length === 0) return 'Pick at least one task.';
  if (form.mode === 'pick' && form.picked.length > opts.limits.maxRuns) {
    return `Pick at most ${opts.limits.maxRuns} tasks.`;
  }
  if (form.mode === 'next' && (form.next < 1 || form.next > opts.limits.maxRuns)) {
    return `Choose 1 to ${opts.limits.maxRuns} tasks.`;
  }
  if (form.mode === 'next' && opts.queued.length === 0 && !form.instruction.trim()) {
    return 'Nothing is queued. Write an instruction to run it as a new task.';
  }
  if (form.instruction.trim().length > opts.limits.instructionMax) {
    return `Keep the instruction under ${opts.limits.instructionMax} characters.`;
  }
  if (form.usdCap.trim()) {
    const cap = parseUsd(form.usdCap);
    if (cap === null) return 'The USD cap must be a positive amount, like 2 or 2.50.';
    if (cap > opts.limits.maxUsdCap) return `The USD cap can be at most $${opts.limits.maxUsdCap} per run.`;
  }
  if (form.planOnly && !opts.planOnly.supported) return 'This project’s runs have no Planner or PM to stop after.';
  return null;
}

export type RunNowEstimate = {
  runs: number;
  /** The whole-run USD cap each run gets, or null when no run-level cap applies. */
  perRunUsd: number | null;
  /** Most the start can spend: runs × per-run cap. Null without a cap. */
  totalUsd: number | null;
  /** What sets the per-run cap. */
  source: 'cap' | 'profile' | null;
};

/**
 * The spend bound shown before starting. Each run's whole-run cap is the
 * lower of the hard cap and the chosen profile's `run.usd`; the start
 * can spend at most that times the number of runs (plus at most the
 * model call in flight when a run reaches its cap). Without a hard cap
 * or a profile with a run cap there's no run-level bound: each agent's
 * own budget applies, and the profile a task's [tag] picks is only known
 * when the run starts.
 */
export function runNowEstimate(form: RunNowForm, opts: RunNowOptions): RunNowEstimate {
  const runs = runCount(form, opts.queued.length);
  const cap = parseUsd(form.usdCap);
  const profileUsd = form.budgetProfile
    ? (opts.budgetProfiles.find((p) => p.name === form.budgetProfile)?.runUsd ?? null)
    : null;
  let perRunUsd: number | null = null;
  let source: RunNowEstimate['source'] = null;
  if (cap !== null && (profileUsd === null || cap <= profileUsd)) {
    perRunUsd = cap;
    source = 'cap';
  } else if (profileUsd !== null) {
    perRunUsd = profileUsd;
    source = 'profile';
  }
  return { runs, perRunUsd, totalUsd: perRunUsd === null ? null : perRunUsd * runs, source };
}

function usd(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** One line for the dialog: "2 runs, one after another · capped at $1.50 each, $3.00 at most". */
export function runNowEstimateText(e: RunNowEstimate, planOnly: boolean): string {
  if (e.runs === 0) return 'Nothing to run yet.';
  const runs = e.runs === 1 ? '1 run' : `${e.runs} runs, one after another`;
  const kind = planOnly ? ' (plan only)' : '';
  if (e.perRunUsd === null || e.totalUsd === null) {
    return `${runs}${kind} · no run cap: each agent's own budget applies. Set a USD cap to bound the spend.`;
  }
  const from = e.source === 'cap' ? 'your cap' : 'the budget profile';
  return e.runs === 1
    ? `${runs}${kind} · stops at ${usd(e.perRunUsd)} (${from}).`
    : `${runs}${kind} · each stops at ${usd(e.perRunUsd)} (${from}), ${usd(e.totalUsd)} at most in total.`;
}

/**
 * Short labels for what a run was started with, from its metadata:
 * "plan only", "cap $2.00", "run 2 of 3", "with an instruction". Empty
 * for runs started without options.
 */
export function runOptionLabels(metadata: Record<string, unknown> | null | undefined): Array<{
  label: string;
  title?: string;
}> {
  const out: Array<{ label: string; title?: string }> = [];
  const o = (metadata?.runOptions ?? null) as Record<string, unknown> | null;
  const b = (metadata?.batch ?? null) as Record<string, unknown> | null;
  if (o?.planOnly === true) out.push({ label: 'plan only', title: 'Stopped after planning; nothing was implemented.' });
  if (typeof o?.usdCap === 'number') {
    out.push({ label: `cap $${o.usdCap.toFixed(2)}`, title: 'Hard USD cap set when the run was started.' });
  }
  if (typeof b?.index === 'number' && typeof b?.total === 'number') {
    out.push({
      label: `run ${b.index} of ${b.total}`,
      title: 'Started together with other runs; they run one after another.',
    });
  }
  if (typeof o?.instruction === 'string' && o.instruction.trim()) {
    out.push({ label: 'with an instruction', title: o.instruction });
  }
  return out;
}
