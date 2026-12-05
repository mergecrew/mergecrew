import type { BudgetSpec } from './lifecycle.js';

/**
 * Options picked in the "Run now" dialog, stored on the run as
 * `daily_runs.metadata.runOptions` so the orchestrator, the runner and
 * the run page all read the same thing.
 *
 * - `instruction`: extra text for this run only. Planner / PM (and the
 *   agents after them) get it next to the task; the task itself is not
 *   changed, so a later run on the same task doesn't inherit it. When
 *   the run was started without a task, the instruction was queued as
 *   the run's task instead (RunService.runNow).
 * - `budgetProfile`: a lifecycle `budgetProfiles` entry for this run,
 *   instead of the one the task's `[tag]` or `default` would pick.
 * - `usdCap`: hard USD cap for the whole run. When the run's spend
 *   reaches it, the run stops and ends `failed` ("budget cap reached").
 *   Combined with the budget profile's `run` cap, the lower one wins.
 * - `planOnly`: the run stops after its planning agent (Planner or PM)
 *   finishes; nothing is implemented. The task goes back to the queue.
 *
 * A start that takes several tasks makes one run per task, run one
 * after another (`RunBatch`).
 */
export interface RunOptions {
  instruction?: string;
  budgetProfile?: string;
  usdCap?: number;
  planOnly?: boolean;
}

/** Several runs started together, run one after another. */
export interface RunBatch {
  id: string;
  /** 1-based position in the batch. */
  index: number;
  total: number;
}

/** Most runs one "Run now" can queue. They run one after another. */
export const MAX_RUNS_PER_START = 5;
export const RUN_INSTRUCTION_MAX = 4000;
/** Upper bound on a run's hard USD cap, to catch typos (an extra zero). */
export const RUN_USD_CAP_MAX = 500;

/** Agent kinds that plan a task; a plan-only run stops after them. */
export const PLANNING_AGENT_KINDS: readonly string[] = ['Planner', 'PM'];

export function isPlanningKind(kind: string | null | undefined): boolean {
  return !!kind && PLANNING_AGENT_KINDS.includes(kind);
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The run's options from its metadata. Unknown or malformed fields are dropped. */
export function runOptionsOf(metadata: unknown): RunOptions {
  const raw = obj(obj(metadata)?.runOptions);
  if (!raw) return {};
  const out: RunOptions = {};
  if (typeof raw.instruction === 'string' && raw.instruction.trim()) out.instruction = raw.instruction;
  if (typeof raw.budgetProfile === 'string' && raw.budgetProfile) out.budgetProfile = raw.budgetProfile;
  if (typeof raw.usdCap === 'number' && Number.isFinite(raw.usdCap) && raw.usdCap > 0) out.usdCap = raw.usdCap;
  if (raw.planOnly === true) out.planOnly = true;
  return out;
}

/** The batch the run belongs to, or null for a run started on its own. */
export function runBatchOf(metadata: unknown): RunBatch | null {
  const raw = obj(obj(metadata)?.batch);
  if (!raw || typeof raw.id !== 'string') return null;
  const index = Number(raw.index);
  const total = Number(raw.total);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < index) return null;
  return { id: raw.id, index, total };
}

/**
 * Whether the run is a dry run. The project's dry-run setting is copied
 * onto the run (`daily_runs.metadata.dryRun`) when the run starts, so
 * turning it on or off mid-run doesn't change a run already going.
 * Null for a run started before the setting was recorded: callers fall
 * back to the project's current setting.
 */
export function runDryRunOf(metadata: unknown): boolean | null {
  const v = obj(metadata)?.dryRun;
  return typeof v === 'boolean' ? v : null;
}

/**
 * The whole-run cap: the budget profile's `run` cap and the run's hard
 * USD cap, the lower USD figure winning. Undefined when neither is set.
 */
export function effectiveRunCap(
  profileRun: BudgetSpec | undefined,
  usdCap: number | undefined,
): BudgetSpec | undefined {
  if (!profileRun && usdCap === undefined) return undefined;
  const out: BudgetSpec = { ...(profileRun ?? {}) };
  if (usdCap !== undefined) out.usd = out.usd === undefined ? usdCap : Math.min(out.usd, usdCap);
  return out;
}

/** What set the run's cap, for the stop reason: "run cap $2.00", "budget profile \"research\"". */
export function runCapSource(opts: {
  profileName?: string | null;
  profileRun?: BudgetSpec;
  usdCap?: number;
}): string {
  const parts: string[] = [];
  if (opts.usdCap !== undefined) parts.push(`run cap $${opts.usdCap.toFixed(2)}`);
  if (opts.profileName && opts.profileRun) parts.push(`budget profile "${opts.profileName}"`);
  return parts.join(', ');
}
