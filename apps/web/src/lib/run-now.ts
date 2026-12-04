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
  /**
   * The whole-run USD cap each run gets when it is the same for every
   * run; the highest one when they differ. Null when no run has a cap.
   */
  perRunUsd: number | null;
  /** Most the start can spend: the sum of the runs' caps. Null when any run has none. */
  totalUsd: number | null;
  /**
   * What sets the per-run cap: the hard cap typed in the dialog, the
   * budget profile picked in the dialog, the lifecycle's `default`
   * profile, a task's own `[tag]` profile; `profiles` when the runs'
   * profiles differ, `mixed` when the hard cap sets some runs' caps and
   * profiles set the others. Null when no run has a cap.
   */
  source: 'cap' | 'profile' | 'default-profile' | 'task-tag' | 'profiles' | 'mixed' | null;
  /** Some runs have a cap and some don't (no total bound). */
  partial?: boolean;
  /** The runs' caps differ; `perRunUsd` is the highest. */
  varies?: boolean;
};

type RunCap = { usd: number | null; source: Exclude<RunNowEstimate['source'], 'profiles' | 'mixed' | null> | null };

/** The tasks the form would start, in order (the next N queued, or the picked ones). */
function targetedTasks(form: RunNowForm, opts: RunNowOptions): RunNowOptions['queued'] {
  if (form.mode === 'pick') return opts.queued.filter((q) => form.picked.includes(q.id));
  return opts.queued.slice(0, Math.min(Math.max(1, form.next), opts.queued.length));
}

/**
 * One run's cap: the lower of the hard cap and its budget profile's
 * `run.usd`. The profile is the one picked in the dialog, else the one
 * the task's `[tag]` names, else the lifecycle's `default` profile (the
 * same order the runner uses).
 */
function runCap(form: RunNowForm, opts: RunNowOptions, budgetTag: string | null, cap: number | null): RunCap {
  const byName = (name: string | null) => (name ? opts.budgetProfiles.find((p) => p.name === name) : undefined);
  let profile = byName(form.budgetProfile || null);
  let profileSource: RunCap['source'] = 'profile';
  if (!form.budgetProfile) {
    const tagged = byName(budgetTag ? budgetTag.toLowerCase() : null);
    profile = tagged ?? byName('default');
    profileSource = tagged ? 'task-tag' : 'default-profile';
  }
  const profileUsd = profile?.runUsd ?? null;
  if (cap !== null && (profileUsd === null || cap <= profileUsd)) return { usd: cap, source: 'cap' };
  if (profileUsd !== null) return { usd: profileUsd, source: profileSource };
  return { usd: null, source: null };
}

/**
 * The spend bound shown before starting. Each run's whole-run cap is the
 * lower of the hard cap and its budget profile's `run.usd`; the start
 * can spend at most the sum of those (plus at most the model call in
 * flight when a run reaches its cap). A run with neither has no
 * run-level bound: each agent's own budget applies.
 */
export function runNowEstimate(form: RunNowForm, opts: RunNowOptions): RunNowEstimate {
  const runs = runCount(form, opts.queued.length);
  const cap = parseUsd(form.usdCap);
  const tasks = targetedTasks(form, opts);
  // No task queued: an instruction becomes one untagged task.
  const tags = tasks.length > 0 ? tasks.map((t) => t.budgetTag) : runs > 0 ? [null] : [];
  const caps = tags.map((tag) => runCap(form, opts, tag, cap));
  const capped = caps.filter((c) => c.usd !== null);
  if (capped.length === 0) return { runs, perRunUsd: null, totalUsd: null, source: null };
  const amounts = capped.map((c) => c.usd!);
  const sources = new Set(capped.map((c) => c.source));
  const same = amounts.every((a) => a === amounts[0]);
  const partial = capped.length < caps.length;
  return {
    runs,
    perRunUsd: same ? amounts[0]! : Math.max(...amounts),
    totalUsd: partial ? null : amounts.reduce((a, b) => a + b, 0),
    source: sources.size === 1 ? [...sources][0]! : sources.has('cap') ? 'mixed' : 'profiles',
    ...(partial ? { partial: true } : {}),
    ...(same ? {} : { varies: true }),
  };
}

function usd(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const SOURCE_TEXT: Record<Exclude<RunNowEstimate['source'], null>, string> = {
  cap: 'your cap',
  profile: 'the budget profile',
  'default-profile': "the lifecycle's default budget profile",
  'task-tag': "the task's budget profile",
  profiles: "each task's budget profile",
  mixed: "your cap or each task's budget profile",
};

/** One line for the dialog: "2 runs, one after another · each stops at $1.50 (your cap), $3.00 at most". */
export function runNowEstimateText(e: RunNowEstimate, planOnly: boolean): string {
  if (e.runs === 0) return 'Nothing to run yet.';
  const runs = e.runs === 1 ? '1 run' : `${e.runs} runs, one after another`;
  const kind = planOnly ? ' (plan only)' : '';
  if (e.perRunUsd === null || e.source === null) {
    return `${runs}${kind} · no run cap: each agent's own budget applies. Set a USD cap to bound the spend.`;
  }
  const from = SOURCE_TEXT[e.source];
  if (e.partial || e.totalUsd === null) {
    return `${runs}${kind} · some runs stop at up to ${usd(e.perRunUsd)} (${from}); the others have no run cap. Set a USD cap to bound the spend.`;
  }
  if (e.runs === 1) return `${runs}${kind} · stops at ${usd(e.perRunUsd)} (${from}).`;
  const each = e.varies ? `each stops at its run cap (up to ${usd(e.perRunUsd)})` : `each stops at ${usd(e.perRunUsd)}`;
  return `${runs}${kind} · ${each} (${from}), ${usd(e.totalUsd)} at most in total.`;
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
