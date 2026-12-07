import { z } from 'zod';
import { ProviderRef } from './capability.js';
import { validatePathGlob } from './path-glob.js';
import {
  DEFAULT_MAX_STEPS_PER_RUN,
  DEFAULT_MAX_TOOL_CALLS_PER_STEP,
  customSkillNameProblem,
} from './agent-tool-policy.js';

export const GateKind = z.enum(['auto', 'notify', 'require-approval']);
export type GateKind = z.infer<typeof GateKind>;

export const TransitionDef = z.object({
  to: z.string(),
  when: z.string().default('true'),
  gate: GateKind.default('auto'),
});
export type TransitionDef = z.infer<typeof TransitionDef>;

export const WorkflowDef = z.object({
  id: z.string(),
  /** Human-facing summary shown in the lifecycle editor and run timeline. */
  description: z.string().optional(),
  agents: z.array(z.string()),
  out: z.array(z.string()).default([]),
  transitions: z.array(TransitionDef).default([]),
});
export type WorkflowDef = z.infer<typeof WorkflowDef>;

export const HumanGatesDef = z.object({
  production_promote: GateKind.default('require-approval'),
  sensitive_path_patterns: z.array(z.string()).default([]),
});
export type HumanGatesDef = z.infer<typeof HumanGatesDef>;

export const SkillBindingDef = z.union([
  z.string(),
  z.object({
    name: z.string(),
    config: z.record(z.string(), z.unknown()).optional(),
  }),
]);

/** Token / USD cap. Shared by agent budgets and budget profiles. */
export const BudgetSpec = z.object({
  tokens: z.number().int().positive().optional(),
  usd: z.number().positive().optional(),
});
export type BudgetSpec = z.infer<typeof BudgetSpec>;

/**
 * Conditional agent (specialist reviewers). When set, the agent only
 * runs if the run's changeset touches at least one path matching one of
 * `changedPaths` (picomatch globs, repo-relative, `dot: true`). The
 * runner evaluates it right before the step would start, against the
 * run branch diffed with the base branch. No match: the step completes
 * as skipped with the reason, makes no model call, and a Reviewer-kind
 * agent counts as approving. See docs/concepts.md#agents-and-roles.
 */
export const RunWhenDef = z
  .object({
    changedPaths: z
      .array(z.string())
      .min(1, 'runWhen.changedPaths needs at least one glob')
      .superRefine((globs, ctx) => {
        globs.forEach((g, i) => {
          const problem = validatePathGlob(g);
          if (problem) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [i],
              message: `invalid glob "${g}": ${problem}`,
            });
          }
        });
      }),
  })
  .strict();
export type RunWhenDef = z.infer<typeof RunWhenDef>;

/**
 * Clearing of old read-only tool results in long agent steps. Once the
 * conversation passes `trigger` tokens, the oldest results of re-runnable
 * reads (`repo.read_file`, `repo.search`, …) go to the model as a short
 * stub, keeping the last `keep` results; `clearAtLeast` tokens must be
 * cleared at once or nothing is. Each clear breaks the prompt cache, so
 * it happens rarely and in large chunks. Transcripts keep the full output.
 * On by default; `false` turns it off, `true` uses the defaults.
 */
export const ContextTrimDef = z
  .object({
    trigger: z.number().int().min(1000).optional(),
    keep: z.number().int().min(0).optional(),
    clearAtLeast: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (t) => t.trigger === undefined || t.clearAtLeast === undefined || t.clearAtLeast < t.trigger,
    {
      message: 'contextTrim.clearAtLeast must be below contextTrim.trigger',
      path: ['clearAtLeast'],
    },
  );
export type ContextTrimDef = z.infer<typeof ContextTrimDef>;

export const AgentDefinition = z.object({
  kind: z.string(),
  /**
   * One-paragraph human-facing summary of what the agent does and the value
   * it produces. Distinct from `systemPrompt` (which is sent to the model);
   * this is for humans browsing the project.
   */
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  model: z.string().optional(),
  fallback: z.array(ProviderRef).default([]),
  skills: z.array(SkillBindingDef).default([]),
  do_not_touch: z.array(z.string()).default([]),
  /** Model turns in one agent step. */
  maxStepsPerRun: z.number().int().positive().default(DEFAULT_MAX_STEPS_PER_RUN),
  /** Tool calls across all turns of one agent step. */
  maxToolCallsPerStep: z.number().int().positive().default(DEFAULT_MAX_TOOL_CALLS_PER_STEP),
  /** Clear old read-only tool results in long steps (default on). */
  contextTrim: z.union([z.boolean(), ContextTrimDef]).optional(),
  budget: z
    .object({
      tokens: z.number().int().positive().optional(),
      usd: z.number().positive().optional(),
    })
    .optional(),
  /**
   * Cumulative cap on this agent kind's spend across one workflow run
   * (#351). For multi-agent careful graphs with a reviewer loop-back,
   * a single kind can run multiple times — `budget` caps each step,
   * `runBudget` caps the kind's *total* across the run. The runner
   * loads prior model-turn spend by kind and clamps the next step's
   * effective budget to the lesser of (per-step budget, run-budget
   * minus prior spend). A kind that's already at or over its
   * runBudget never gets to run.
   */
  runBudget: z
    .object({
      tokens: z.number().int().positive().optional(),
      usd: z.number().positive().optional(),
    })
    .optional(),
  /** Run this agent only when the change touches matching paths. */
  runWhen: RunWhenDef.optional(),
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

export const CustomSkillDef = z.object({
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  endpoint: z.string().url().optional(),
  authRef: z.string().optional(),
  sideEffectClass: z.enum(['read', 'write_workspace', 'write_external', 'irreversible']).default('read'),
});
export type CustomSkillDef = z.infer<typeof CustomSkillDef>;

/**
 * Per-project runner-sandbox configuration (#559). The supervisor reads
 * this block from the project's lifecycle yaml and threads it through
 * `SandboxDriver.start({ image, resources })`. Field shapes (k8s-style
 * memory + duration strings) match what the project-settings UI surfaces.
 * Parsing into numeric driver inputs lives in `apps/runner/src/runner-config.ts`.
 */
export const RunnerResources = z.object({
  /** Logical CPUs. Accepts integer or fractional ("0.5"). Drivers map to --cpus. */
  cpu: z.number().positive().optional(),
  /** k8s-style memory: "512Mi", "1Gi", "4Gi", or a plain number = MB. */
  memory: z
    .string()
    .regex(/^\d+(\.\d+)?(Mi|Gi|G|M)?$/, 'memory must match e.g. 512Mi / 1Gi / 4G')
    .optional(),
  /** Maximum processes. Driver maps to --pids-limit. */
  pids: z.number().int().positive().optional(),
  /** Sandbox-wide wall clock: "30m", "1h", "120s". */
  timeout: z
    .string()
    .regex(/^\d+(\.\d+)?(s|m|h)?$/, 'timeout must match e.g. 30m / 1h / 120s')
    .optional(),
});
export type RunnerResources = z.infer<typeof RunnerResources>;

/**
 * Per-project cache config (#572). Each `cache.paths` entry is an
 * in-container path that gets bound to a per-project directory on
 * the supervisor host. Paths starting with `~/` resolve against the
 * sandbox user's home (`/home/mergecrew`); other absolute paths are
 * used verbatim. Relative paths resolve against `/workspace`.
 */
export const RunnerCacheConfig = z.object({
  paths: z.array(z.string().min(1)).default([]),
});
export type RunnerCacheConfig = z.infer<typeof RunnerCacheConfig>;

/**
 * Per-project workspace setup script (#572). Runs once per workspace
 * (sentinel-deduped by hash) before the first agent step. Each
 * command must be a single line; the runner shells them via
 * `/bin/sh -c`. Common uses: `pip install -e .[dev]`, vendor a
 * checkout, prime fixtures.
 */
export const RunnerSetupConfig = z.array(z.string().min(1));
export type RunnerSetupConfig = z.infer<typeof RunnerSetupConfig>;

/**
 * Per-project sandbox egress. On a runner with the egress proxy
 * (docs/runners.md#network-egress), build commands reach these hosts,
 * plus the package registries for the project's stack, through the
 * proxy and nothing else. With no hosts at all, or on a runner without
 * the proxy, the sandbox runs with `--network none`.
 */
export const RunnerEgressConfig = z.object({
  /**
   * Hostnames the sandbox may reach, on top of the registries.
   * Wildcards via `*.example.com`.
   */
  allow: z.array(z.string().min(1)).default([]),
  /**
   * Allow the package registries for the detected stack (npm, PyPI, Go
   * module proxy, crates.io, RubyGems, Maven Central / Gradle, Packagist,
   * NuGet). Default true; `false` limits egress to `allow`.
   */
  registries: z.boolean().optional(),
});
export type RunnerEgressConfig = z.infer<typeof RunnerEgressConfig>;

export const RunnerConfig = z.object({
  /**
   * OCI image ref the docker SandboxDriver pulls and launches. When
   * absent, the driver falls back to its `defaultImage` (RUNNER_DEFAULT_IMAGE
   * env, or the hard-coded fallback). See docs/runners.md#runner-workspace-images.
   */
  image: z.string().min(1).optional(),
  resources: RunnerResources.optional(),
  setup: RunnerSetupConfig.optional(),
  cache: RunnerCacheConfig.optional(),
  egress: RunnerEgressConfig.optional(),
});
export type RunnerConfig = z.infer<typeof RunnerConfig>;

/**
 * Per-command override for the build skills (#566). When detection
 * picks the wrong command — corporate `mvn` wrapper, a Makefile that
 * orchestrates a polyrepo build, a Python project that uses `nox`
 * instead of `pytest` directly — the project pins exact `cmd` + `args`
 * here. The override fully replaces the detected command.
 */
export const BuildCommandDef = z.object({
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
});
export type BuildCommandDef = z.infer<typeof BuildCommandDef>;

export const BuildConfig = z.object({
  commands: z
    .object({
      install: BuildCommandDef.optional(),
      typecheck: BuildCommandDef.optional(),
      lint: BuildCommandDef.optional(),
      test: BuildCommandDef.optional(),
      integration: BuildCommandDef.optional(),
    })
    .optional(),
});
export type BuildConfig = z.infer<typeof BuildConfig>;

/**
 * Per-agent override inside a budget profile. Either the shorthand
 * `{ usd, tokens }`, which caps the agent at that much per step AND in
 * total for the run, or the explicit `{ budget, runBudget }` form that
 * mirrors AgentDefinition. Overrides are per dimension: a field the
 * profile leaves out keeps the agent's own value.
 */
export const BudgetProfileAgentOverride = z
  .object({
    tokens: z.number().int().positive().optional(),
    usd: z.number().positive().optional(),
    budget: BudgetSpec.strict().optional(),
    runBudget: BudgetSpec.strict().optional(),
  })
  .strict()
  .superRefine((o, ctx) => {
    const shorthand = o.tokens !== undefined || o.usd !== undefined;
    const explicit = o.budget !== undefined || o.runBudget !== undefined;
    if (shorthand && explicit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'use either { usd, tokens } or { budget, runBudget }, not both',
      });
    }
    if (!shorthand && !explicit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'an agent override needs usd, tokens, budget or runBudget',
      });
    }
  });
export type BudgetProfileAgentOverride = z.infer<typeof BudgetProfileAgentOverride>;

/**
 * Budget profile (per-task budgets). A task picks one with a leading
 * `[name]` tag in its intent body; `default` (when defined) applies to
 * every other run. `run` caps the whole run's spend: when it is hit the
 * run stops as failed with reason `run_budget_exhausted`. `agents`
 * overrides agent budgets for that run only. `workflow` names the
 * workflow the run starts with (default: the first one), e.g. one
 * without a Planner for small tasks.
 */
export const BudgetProfile = z
  .object({
    description: z.string().optional(),
    run: BudgetSpec.strict().optional(),
    agents: z.record(z.string(), BudgetProfileAgentOverride).default({}),
    workflow: z.string().min(1).optional(),
  })
  .strict();
export type BudgetProfile = z.infer<typeof BudgetProfile>;

/** Profile names double as intent tags: `[research] Find …`. */
export const BUDGET_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Agent refs a lifecycle may use without defining them: the careful
 * stock agents (resolved by `resolveAgentByRef`) and the default
 * roster agents (the runner falls back to their definitions in the
 * default lifecycle). Kept in sync by
 * packages/domain/test/lifecycle-validation.test.ts.
 */
export const BUILTIN_AGENT_REFS: readonly string[] = [
  'planner',
  'coder',
  'reviewer',
  'discovery',
  'pm',
  'backend_engineer',
  'frontend_engineer',
  'qa',
  'sre',
  'observation',
  'design_reviewer',
  'bug_triage',
  'doc_writer',
];

const MergecrewConfigShape = z.object({
  version: z.literal(1),
  lifecycle: z.object({
    workflows: z.array(WorkflowDef),
    human_gates: HumanGatesDef.optional(),
  }),
  agents: z.record(z.string(), AgentDefinition).default({}),
  skills: z.record(z.string(), CustomSkillDef).default({}),
  runner: RunnerConfig.optional(),
  build: BuildConfig.optional(),
  budgetProfiles: z.record(z.string(), BudgetProfile).optional(),
  // Projects where mergecrew merges its own pull requests: when it
  // updates an open PR with its base branch (see branch-update.ts).
  autoMerge: z
    .object({
      updateBranches: z.enum(['conflicting', 'behind', 'off']).optional(),
    })
    .strict()
    .optional(),
});

/**
 * Cross-field checks: every agent a workflow or budget profile names
 * must exist (defined under `agents:` or built in), a profile's
 * `workflow` must be one of the lifecycle's workflows, profile names
 * must be usable as intent tags, and custom skills can't take a
 * built-in skill's name or a reserved prefix.
 */
export const MergecrewConfig = MergecrewConfigShape.superRefine((cfg, ctx) => {
  const known = new Set<string>([...Object.keys(cfg.agents ?? {}), ...BUILTIN_AGENT_REFS]);
  const definedList = () => Object.keys(cfg.agents ?? {}).join(', ') || '(none)';
  cfg.lifecycle.workflows.forEach((wf, wi) => {
    wf.agents.forEach((ref, ai) => {
      if (!known.has(ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lifecycle', 'workflows', wi, 'agents', ai],
          message: `workflow "${wf.id}" names unknown agent "${ref}"; define it under agents: (defined: ${definedList()})`,
        });
      }
    });
  });
  for (const name of Object.keys(cfg.skills ?? {})) {
    const problem = customSkillNameProblem(name);
    if (problem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['skills', name], message: problem });
    }
  }
  for (const [name, profile] of Object.entries(cfg.budgetProfiles ?? {})) {
    if (!BUDGET_PROFILE_NAME_RE.test(name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['budgetProfiles', name],
        message: `budget profile name "${name}" must be lowercase letters, digits, "-" or "_" (it is used as an intent tag like [${name}])`,
      });
    }
    for (const ref of Object.keys(profile.agents ?? {})) {
      if (!known.has(ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['budgetProfiles', name, 'agents', ref],
          message: `budget profile "${name}" names unknown agent "${ref}" (defined: ${definedList()})`,
        });
      }
    }
    if (
      profile.workflow !== undefined &&
      !cfg.lifecycle.workflows.some((wf) => wf.id === profile.workflow)
    ) {
      const ids = cfg.lifecycle.workflows.map((wf) => wf.id).join(', ') || '(none)';
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['budgetProfiles', name, 'workflow'],
        message: `budget profile "${name}" names unknown workflow "${profile.workflow}" (workflows: ${ids})`,
      });
    }
  }
});
export type MergecrewConfig = z.infer<typeof MergecrewConfig>;
