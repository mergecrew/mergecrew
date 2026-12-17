import { MergecrewError } from './errors.js';
import { isTrustedOrgId } from './trusted-orgs.js';

/**
 * Whether runs can start for a project (or, without project facts, for an
 * org), and if not, every reason why.
 *
 * One pure check shared by every surface that answers "can this run?":
 * the project status in the sidebar and the Status tile, "Run now" (the
 * button and the API), and the scheduler. Callers load the facts (see
 * `loadRunReadinessFacts` in `@mergecrew/db`) and evaluate them here, so
 * all of them agree.
 *
 * A pause always wins: a paused org or project is never runnable, and
 * its blocker comes first.
 */

/** Every reason runs can't start, in the order `evaluateRunReadiness` reports them. */
export const RUN_BLOCKER_CODES = [
  /** A read-only demo project (outside demo mode). */
  'demo_project',
  /** The org-wide kill switch is on. */
  'runs_paused_org',
  /** Runs are paused for this project. */
  'runs_paused_project',
  /** The org's runner profile is `none`. */
  'runner_profile_missing',
  /** `instance_builtin` on an org that isn't trusted for the built-in runner. */
  'runner_not_trusted',
  /** A runner profile kind nothing can run yet. */
  'runner_profile_unsupported',
  /** A self-hosted runner profile, but no runner has checked in. */
  'runner_not_checked_in',
  /** A self-hosted runner checked in before, but not recently: it's offline. */
  'runner_offline',
  /** No LLM provider is configured. */
  'llm_provider_missing',
  /** Providers exist, but none has the credential (or endpoint) it needs. */
  'llm_provider_unusable',
  /** Usable providers exist, but no LLM profile routes to one of their models. */
  'llm_no_routable_model',
  /**
   * The org reached its monthly spend limit (#888). `loadRunReadinessFacts`
   * in `@mergecrew/db` sets `RunReadinessFacts.spendLimit` from the org's
   * month-to-date spend.
   */
  'spend_limit_reached',
  /** No GitHub repo is connected to the project. */
  'repo_not_connected',
  /** The connected repo was switched off (its installation no longer reaches it). */
  'repo_disabled',
  /** The project has no dev deploy target. */
  'dev_target_missing',
  /** The project has no lifecycle. */
  'lifecycle_missing',
] as const;

export type RunBlockerCode = (typeof RUN_BLOCKER_CODES)[number];

/** The part of setup a blocker belongs to. */
export type RunBlockerArea =
  | 'demo'
  | 'pause'
  | 'runner'
  | 'llm'
  | 'repo'
  | 'dev_target'
  | 'lifecycle'
  | 'spend';

export interface RunBlocker {
  code: RunBlockerCode;
  area: RunBlockerArea;
  /** Whether the org or the project has to change to clear it. */
  scope: 'org' | 'project';
  /** Lower-case sentence without a final period, ready to show as is. */
  message: string;
}

/**
 * - `demo`: a read-only demo project.
 * - `paused`: the org or the project is paused.
 * - `setup_incomplete`: something has to be set up before runs can start.
 * - `active`: runs can start.
 */
export type RunReadinessStatus = 'demo' | 'paused' | 'setup_incomplete' | 'active';

export interface RunReadiness {
  runnable: boolean;
  status: RunReadinessStatus;
  paused: boolean;
  /** Which pause applies; the org's when both do. */
  pausedScope: 'org' | 'project' | null;
  pausedReason: string | null;
  /** In order: demo, pause, runner, LLM, spend, then project setup. */
  blockers: RunBlocker[];
}

export interface RunReadinessLlmProvider {
  id: string;
  kind: string;
  hasCredential: boolean;
  endpoint: string | null;
  /** Model ids the provider declares (`capabilityOverrides.models`). */
  models: string[];
}

export interface RunReadinessFacts {
  org: {
    runsPausedAt: Date | string | null;
    runsPauseReason: string | null;
  };
  runner: {
    /** The org's runner profile kind; `none` when there is no profile. */
    kind: string;
    /** Whether the org may use `instance_builtin` (see trusted-orgs). */
    trustedForBuiltin: boolean;
    /**
     * Self-hosted runners that are not revoked and checked in recently
     * (`RUNNER_ONLINE_WINDOW_MS` in `@mergecrew/db`).
     */
    checkedInAgents: number;
    /**
     * When a self-hosted runner last checked in, if one ever did. Only
     * read when none checked in recently, to say since when it's offline.
     */
    lastCheckInAt?: Date | string | null;
  };
  llm: {
    /**
     * False when agent steps don't call a model (the stub agent used by
     * demo mode and the e2e harness); the LLM checks are skipped then.
     */
    required: boolean;
    providers: RunReadinessLlmProvider[];
    /** Each LLM profile's `preferenceOrder` (`<providerId>/<modelId>` refs). */
    profiles: Array<{ preferenceOrder: unknown }>;
  };
  /** The org's monthly spend limit: `reached` stops new runs. */
  spendLimit?: { reached: boolean; message?: string } | null;
  /** Omitted for an org-level check. */
  project?: {
    /** A demo project that can't start runs (demo mode off). */
    demoReadOnly: boolean;
    runsPausedAt: Date | string | null;
    runsPauseReason: string | null;
    repoConnected: boolean;
    /** Connected, but switched off; the runner ignores it. */
    repoDisabled?: boolean;
    hasDevTarget: boolean;
    hasLifecycle: boolean;
  };
}

/** Runner profile kinds that have a working consumer. */
export const RUNNABLE_RUNNER_KINDS: ReadonlySet<string> = new Set([
  'instance_builtin',
  'agent',
  'fargate_byo',
  'github_actions',
]);

/** Runner profile kinds that need a self-hosted runner to have checked in. */
export const CHECK_IN_RUNNER_KINDS: ReadonlySet<string> = new Set(['agent']);

type Env = Record<string, string | undefined>;

/**
 * Agent steps run the stub agent instead of a model (demo mode, or the
 * e2e harness): no LLM provider is needed then. Mirrors the switch in
 * `@mergecrew/agent-runtime`.
 */
export function agentStubEnabled(env: Env = process.env): boolean {
  return env.MERGECREW_AGENT_STUB === '1' || env.MERGECREW_DEMO_MODE === '1';
}

/** A demo project is read-only unless the deployment runs in demo mode. */
export function demoProjectReadOnly(demo: boolean, env: Env = process.env): boolean {
  return demo && env.MERGECREW_DEMO_MODE !== '1';
}

/** A provider has what it needs to make a call: an endpoint (Ollama) or a credential. */
export function llmProviderUsable(
  p: Pick<RunReadinessLlmProvider, 'kind' | 'hasCredential' | 'endpoint'>,
): boolean {
  if (p.kind === 'ollama') return Boolean(p.endpoint);
  return p.hasCredential;
}

/**
 * Whether some LLM profile routes to a model of a usable provider. The
 * runner resolves models through a profile's `preferenceOrder`, so a
 * provider no profile points at can't serve a step.
 */
export function llmRoutable(
  providers: RunReadinessLlmProvider[],
  profiles: Array<{ preferenceOrder: unknown }>,
): boolean {
  const usable = new Map(providers.filter(llmProviderUsable).map((p) => [p.id, p] as const));
  for (const profile of profiles) {
    const refs = Array.isArray(profile.preferenceOrder) ? profile.preferenceOrder : [];
    for (const ref of refs) {
      if (typeof ref !== 'string') continue;
      const slash = ref.indexOf('/');
      if (slash < 0) continue;
      const provider = usable.get(ref.slice(0, slash));
      if (provider?.models.includes(ref.slice(slash + 1))) return true;
    }
  }
  return false;
}

const withReason = (base: string, reason: string | null) => (reason ? `${base}: ${reason}` : base);

/** "Dec 16, 08:03 UTC", or null for a missing or unreadable time. */
function utcTime(at: Date | string | null | undefined): string | null {
  if (!at) return null;
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  const s = d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  });
  return `${s} UTC`;
}

/** Evaluate readiness. Pure. */
export function evaluateRunReadiness(f: RunReadinessFacts): RunReadiness {
  const blockers: RunBlocker[] = [];
  const add = (
    code: RunBlockerCode,
    area: RunBlockerArea,
    scope: 'org' | 'project',
    message: string,
  ) => blockers.push({ code, area, scope, message });
  const p = f.project;

  if (p?.demoReadOnly) add('demo_project', 'demo', 'project', 'this is a read-only demo project');

  const orgPaused = Boolean(f.org.runsPausedAt);
  const projectPaused = Boolean(p?.runsPausedAt);
  if (orgPaused)
    add(
      'runs_paused_org',
      'pause',
      'org',
      withReason('runs paused org-wide', f.org.runsPauseReason),
    );
  if (projectPaused) {
    add(
      'runs_paused_project',
      'pause',
      'project',
      withReason('runs paused for this project', p!.runsPauseReason),
    );
  }

  const kind = f.runner.kind || 'none';
  if (kind === 'none') {
    add(
      'runner_profile_missing',
      'runner',
      'org',
      'no runner is connected — connect your own runner from Settings → Runner profile',
    );
  } else if (kind === 'instance_builtin' && !f.runner.trustedForBuiltin) {
    add(
      'runner_not_trusted',
      'runner',
      'org',
      'the built-in runner isn’t available to this organization — connect your own runner from Settings → Runner profile',
    );
  } else if (!RUNNABLE_RUNNER_KINDS.has(kind)) {
    add(
      'runner_profile_unsupported',
      'runner',
      'org',
      `runner profile '${kind}' is not yet supported`,
    );
  } else if (CHECK_IN_RUNNER_KINDS.has(kind) && f.runner.checkedInAgents < 1) {
    const lastSeen = utcTime(f.runner.lastCheckInAt);
    if (lastSeen) {
      add(
        'runner_offline',
        'runner',
        'org',
        `runner offline since ${lastSeen} — start it again, or start one with a token from Settings → Agent tokens`,
      );
    } else {
      add(
        'runner_not_checked_in',
        'runner',
        'org',
        'no runner has checked in yet — start one with a token from Settings → Agent tokens',
      );
    }
  }

  if (f.llm.required) {
    if (f.llm.providers.length === 0) {
      add(
        'llm_provider_missing',
        'llm',
        'org',
        'add an LLM provider from Settings → LLM → Providers before starting runs',
      );
    } else if (!f.llm.providers.some(llmProviderUsable)) {
      add(
        'llm_provider_unusable',
        'llm',
        'org',
        'no LLM provider has an API key or endpoint — update one from Settings → LLM → Providers',
      );
    } else if (!llmRoutable(f.llm.providers, f.llm.profiles)) {
      add(
        'llm_no_routable_model',
        'llm',
        'org',
        'no LLM profile points at a model of a configured provider — update it from Settings → LLM → Profiles',
      );
    }
  }

  if (f.spendLimit?.reached) {
    add(
      'spend_limit_reached',
      'spend',
      'org',
      f.spendLimit.message ?? 'the org reached its monthly spend limit',
    );
  }

  if (p) {
    if (!p.repoConnected) {
      add(
        'repo_not_connected',
        'repo',
        'project',
        'connect a GitHub repo from Project settings → Repository to enable runs',
      );
    } else if (p.repoDisabled) {
      add(
        'repo_disabled',
        'repo',
        'project',
        'the connected GitHub repo is no longer reachable — save it again from Project settings → Repository',
      );
    }
    if (!p.hasDevTarget) {
      add(
        'dev_target_missing',
        'dev_target',
        'project',
        'add a dev deploy target from Project settings → Deploy targets to enable runs',
      );
    }
    if (!p.hasLifecycle) {
      add(
        'lifecycle_missing',
        'lifecycle',
        'project',
        'project has no lifecycle — save a mergecrew.yaml from the Lifecycle page to enable runs',
      );
    }
  }

  const paused = orgPaused || projectPaused;
  const status: RunReadinessStatus = p?.demoReadOnly
    ? 'demo'
    : paused
      ? 'paused'
      : blockers.length > 0
        ? 'setup_incomplete'
        : 'active';
  return {
    runnable: blockers.length === 0,
    status,
    paused,
    pausedScope: orgPaused ? 'org' : projectPaused ? 'project' : null,
    pausedReason: orgPaused
      ? f.org.runsPauseReason
      : projectPaused
        ? (p!.runsPauseReason ?? null)
        : null,
    blockers,
  };
}

/**
 * The facts a loader reads from the database (`loadRunReadinessFacts` in
 * `@mergecrew/db`): everything but what this deployment's environment
 * decides.
 */
export interface StoredRunReadinessFacts {
  org: RunReadinessFacts['org'];
  runner: Omit<RunReadinessFacts['runner'], 'trustedForBuiltin'>;
  llm: Omit<RunReadinessFacts['llm'], 'required'>;
  spendLimit?: RunReadinessFacts['spendLimit'];
  project?: Omit<NonNullable<RunReadinessFacts['project']>, 'demoReadOnly'> & { demo: boolean };
}

/**
 * Evaluate stored facts with this deployment's environment: built-in
 * runner trust, the stub agent (no LLM needed) and demo mode. The API and
 * the scheduler both call this, so they agree.
 */
export function evaluateStoredRunReadiness(
  organizationId: string,
  facts: StoredRunReadinessFacts,
  env: Env = process.env,
): RunReadiness {
  const { project, ...org } = facts;
  return evaluateRunReadiness({
    ...org,
    runner: { ...facts.runner, trustedForBuiltin: isTrustedOrgId(organizationId, env) },
    llm: { ...facts.llm, required: !agentStubEnabled(env) },
    ...(project
      ? {
          project: {
            demoReadOnly: demoProjectReadOnly(project.demo, env),
            runsPausedAt: project.runsPausedAt,
            runsPauseReason: project.runsPauseReason,
            repoConnected: project.repoConnected,
            repoDisabled: project.repoDisabled,
            hasDevTarget: project.hasDevTarget,
            hasLifecycle: project.hasLifecycle,
          },
        }
      : {}),
  });
}

/** The message of the blocker to show first, or null when runnable. */
export function firstRunBlockerMessage(r: Pick<RunReadiness, 'blockers'>): string | null {
  return r.blockers[0]?.message ?? null;
}

/**
 * Runs can't start: "Run now" on a project that isn't ready. 409 with
 * the first blocker as the message and every blocker in `details`.
 */
export class RunNotReadyError extends MergecrewError {
  constructor(readiness: Pick<RunReadiness, 'status' | 'blockers'>) {
    super(
      'RUN_NOT_READY',
      firstRunBlockerMessage(readiness) ?? 'runs can’t start right now',
      { status: readiness.status, blockers: readiness.blockers },
      409,
    );
    this.name = 'RunNotReadyError';
  }
}
