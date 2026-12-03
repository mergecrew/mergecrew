/**
 * Request parsing for "Run now" with options (POST /runs). Pure so the
 * rules are tested without a database; RunService.runNow does the
 * checks that need one (tasks queued, profile defined, pause).
 */
import {
  BUDGET_PROFILE_NAME_RE,
  CAREFUL_GRAPH,
  MAX_RUNS_PER_START,
  ROSTER_GRAPH,
  RUN_INSTRUCTION_MAX,
  RUN_USD_CAP_MAX,
  ValidationError,
  getNodeAgents,
  isPlanningKind,
  parseAndValidateGraphYaml,
  resolveAgentByRef,
  type MergecrewConfig,
} from '@mergecrew/domain';
import { defaultConfig } from '@mergecrew/config-yaml';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RunNowRequest {
  /** Start one run per task, in this order (one after another). */
  intentIds?: string[];
  /** Start runs for the N oldest queued tasks. */
  next?: number;
  instruction?: string;
  budgetProfile?: string;
  usdCap?: number;
  planOnly?: boolean;
  /**
   * True when any option above was sent. A plain `{}` or the older
   * `{ intentId }` body starts a run exactly as before.
   */
  withOptions: boolean;
}

/** Parse and validate the request body. Throws ValidationError with a message for the person. */
export function parseRunNowRequest(body: unknown): RunNowRequest {
  if (body === undefined || body === null) return { withOptions: false };
  if (typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('The request body must be an object.');
  const b = body as Record<string, unknown>;
  const out: RunNowRequest = { withOptions: false };

  if (b.intentId !== undefined && b.intentId !== null && b.intentId !== '') {
    if (b.intentIds !== undefined) throw new ValidationError('Send intentId or intentIds, not both.');
    out.intentIds = [taskId(b.intentId)];
  }
  if (b.intentIds !== undefined) {
    if (!Array.isArray(b.intentIds) || b.intentIds.length === 0) {
      throw new ValidationError('Pick at least one task.');
    }
    const ids = [...new Set(b.intentIds.map(taskId))];
    if (ids.length > MAX_RUNS_PER_START) {
      throw new ValidationError(`Pick at most ${MAX_RUNS_PER_START} tasks; each one gets its own run.`);
    }
    out.intentIds = ids;
    out.withOptions = true;
  }
  if (b.next !== undefined) {
    if (out.intentIds) throw new ValidationError('Pick tasks or "next N queued", not both.');
    if (typeof b.next !== 'number' || !Number.isInteger(b.next) || b.next < 1 || b.next > MAX_RUNS_PER_START) {
      throw new ValidationError(`"Next N queued" must be a whole number from 1 to ${MAX_RUNS_PER_START}.`);
    }
    out.next = b.next;
    out.withOptions = true;
  }
  if (b.instruction !== undefined && b.instruction !== null) {
    if (typeof b.instruction !== 'string') throw new ValidationError('The instruction must be text.');
    const text = b.instruction.trim();
    if (text.length > RUN_INSTRUCTION_MAX) {
      throw new ValidationError(`Keep the instruction under ${RUN_INSTRUCTION_MAX} characters.`);
    }
    if (text) out.instruction = text;
    out.withOptions = true;
  }
  if (b.budgetProfile !== undefined && b.budgetProfile !== null && b.budgetProfile !== '') {
    if (typeof b.budgetProfile !== 'string' || !BUDGET_PROFILE_NAME_RE.test(b.budgetProfile)) {
      throw new ValidationError('The budget profile must be the name of one of the lifecycle budget profiles.');
    }
    out.budgetProfile = b.budgetProfile;
    out.withOptions = true;
  }
  if (b.usdCap !== undefined && b.usdCap !== null && b.usdCap !== '') {
    if (typeof b.usdCap !== 'number' || !Number.isFinite(b.usdCap) || b.usdCap <= 0) {
      throw new ValidationError('The USD cap must be a positive amount.');
    }
    if (b.usdCap > RUN_USD_CAP_MAX) {
      throw new ValidationError(`The USD cap can be at most $${RUN_USD_CAP_MAX} per run.`);
    }
    // Cents are as fine as a cap gets.
    out.usdCap = Math.round(b.usdCap * 100) / 100;
    if (out.usdCap <= 0) throw new ValidationError('The USD cap must be at least $0.01.');
    out.withOptions = true;
  }
  if (b.planOnly !== undefined && b.planOnly !== null) {
    if (typeof b.planOnly !== 'boolean') throw new ValidationError('planOnly must be true or false.');
    if (b.planOnly) out.planOnly = true;
    out.withOptions = true;
  }
  return out;
}

function taskId(v: unknown): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new ValidationError('intentId must be a task id');
  return v;
}

/**
 * The planning agent (Planner or PM kind) a run of this project would
 * dispatch, or null when it has none: a plan-only run needs one. Agent
 * refs come from the project's graph (careful, roster, custom) or, for
 * the workflow profile, from the lifecycle's workflows; a built-in ref
 * the lifecycle doesn't define resolves to its default definition, as
 * at dispatch.
 */
export function planningAgentKind(
  project: { graphProfile: string; graphYaml: string | null },
  cfg: Partial<MergecrewConfig> | null | undefined,
): string | null {
  const agents = cfg?.agents ?? {};
  let refs: string[] = [];
  const graph =
    project.graphProfile === 'careful'
      ? CAREFUL_GRAPH
      : project.graphProfile === 'roster'
        ? ROSTER_GRAPH
        : project.graphProfile === 'custom' && project.graphYaml
          ? safeGraph(project.graphYaml, Object.keys(agents))
          : null;
  if (graph) refs = Object.values(graph.graph.nodes).flatMap((n) => getNodeAgents(n));
  else refs = (cfg?.lifecycle?.workflows ?? []).flatMap((w) => w.agents ?? []);
  const fallback = defaultConfig().agents ?? {};
  for (const ref of refs) {
    const kind = (resolveAgentByRef(agents, ref) ?? fallback[ref])?.kind;
    if (isPlanningKind(kind)) return kind!;
  }
  return null;
}

function safeGraph(yaml: string, refs: string[]) {
  try {
    return parseAndValidateGraphYaml(yaml, { availableAgentRefs: refs });
  } catch {
    return null;
  }
}

/** A budget profile's whole-run cap, for the dialog's estimate. */
export function profileRunCaps(
  cfg: Partial<MergecrewConfig> | null | undefined,
): Array<{ name: string; runUsd: number | null; runTokens: number | null }> {
  const profiles = cfg?.budgetProfiles ?? {};
  return Object.keys(profiles)
    .sort()
    .map((name) => ({
      name,
      runUsd: profiles[name]?.run?.usd ?? null,
      runTokens: profiles[name]?.run?.tokens ?? null,
    }));
}
