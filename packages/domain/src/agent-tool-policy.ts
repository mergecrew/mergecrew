import type { MergecrewConfig } from './lifecycle.js';
import type { SideEffectClass } from './tools.js';

/**
 * Which tools an agent kind can actually use.
 *
 * Single source of truth for two places that used to disagree:
 *
 *   - the agent runtime, which filters an agent's bound skills before
 *     they reach the model (`toolsForAgent` in `@mergecrew/agent-runtime`), and
 *   - lifecycle validation, which warns when a lifecycle binds a skill the
 *     agent's kind will never receive (`lifecycleSkillWarnings` below).
 *
 * Most kinds get every skill they are bound to. Restricted kinds (the
 * planners, reviewers and reporters that should not change the repo) get
 * `read` skills plus a short per-kind allowlist.
 */

/**
 * Side-effect class of every stock skill. Mirrors the definitions in
 * `@mergecrew/skills`; `packages/skills/test/side-effect-catalog.test.ts`
 * fails when the two drift. Lives here so lifecycle validation (which also
 * runs in the browser) doesn't have to load the skill implementations.
 */
export const STOCK_SKILL_SIDE_EFFECTS: Readonly<Record<string, SideEffectClass>> = {
  'build.run_install': 'write_workspace',
  'build.run_typecheck': 'read',
  'build.run_lint': 'read',
  'build.run_unit_tests': 'read',
  'build.run_integration_tests': 'read',
  'changeset.resolve_comment': 'write_external',
  'deploy.dev': 'write_external',
  'deploy.prod': 'irreversible',
  'deploy.status': 'read',
  'deploy.logs': 'read',
  'deploy.url_for_branch': 'read',
  'design.review_screenshot': 'read',
  'email.send_to_org_owner': 'write_external',
  'memory.store': 'write_workspace',
  'memory.recall': 'read',
  'history.search': 'read',
  'history.read': 'read',
  'history.describe': 'read',
  'errors.list_recent': 'read',
  'llm.summarize': 'read',
  'llm.draft_spec': 'read',
  'llm.draft_release_notes': 'read',
  'web.fetch_url': 'write_external',
  'web.screenshot_url': 'write_external',
  'web.lighthouse': 'write_external',
  'web.smoke_check': 'write_external',
  'repo.read_file': 'read',
  'repo.edit_file': 'write_workspace',
  'repo.write_file': 'write_workspace',
  'repo.delete_file': 'write_workspace',
  'repo.move_file': 'write_workspace',
  'repo.list_paths': 'read',
  'repo.search': 'read',
  'repo.git.commit': 'write_external',
  'repo.git.create_branch': 'write_workspace',
  'repo.git.open_pr': 'write_external',
  'repo.git.comment_pr': 'write_external',
  'repo.git.revert_pr': 'write_external',
  'tracker.list_issues': 'read',
  'tracker.get_issue': 'read',
  'tracker.create_issue': 'write_external',
  'tracker.comment_issue': 'write_external',
};

/**
 * Built-in skills that exist in code but aren't registered, because runs
 * can't serve them yet, with the reason. A lifecycle that binds one gets
 * a warning and the agent never sees it, like an unknown skill; the name
 * stays reserved so a custom skill can't take it.
 *
 * `slack.post`: runs have no Slack connection for agents (org alerts and
 * digests use Slack separately).
 */
export const UNSUPPORTED_STOCK_SKILLS: Readonly<Record<string, string>> = {
  'slack.post': 'runs have no Slack connection for agents yet',
};

/**
 * Skills the model provider runs itself (no client executor). `web.search`
 * is Anthropic's server-side search: it reaches any kind that binds it
 * when the step routes to Anthropic, and is ignored on other providers.
 */
export const PROVIDER_NATIVE_SKILLS: ReadonlySet<string> = new Set(['web.search']);

/**
 * Name prefixes kept for built-in skills. A custom skill (`skills:` in
 * mergecrew.yaml) can't use them, so it can never stand in for a current
 * or future built-in skill of the same family.
 */
export const RESERVED_SKILL_PREFIXES: readonly string[] = [
  'repo.',
  'build.',
  'deploy.',
  'tracker.',
  'web.',
];

/**
 * Why `name` can't be a custom skill name, or null when it can. Custom
 * skills must not reuse a built-in skill's name or a reserved prefix.
 */
export function customSkillNameProblem(name: string): string | null {
  if (
    Object.prototype.hasOwnProperty.call(STOCK_SKILL_SIDE_EFFECTS, name) ||
    Object.prototype.hasOwnProperty.call(UNSUPPORTED_STOCK_SKILLS, name) ||
    PROVIDER_NATIVE_SKILLS.has(name)
  ) {
    return `custom skill "${name}" has the name of a built-in skill; custom skills can't replace built-in ones. Rename it (for example "custom.${name}")`;
  }
  const prefix = RESERVED_SKILL_PREFIXES.find((p) => name.startsWith(p));
  if (prefix) {
    return `custom skill "${name}" uses the reserved prefix "${prefix}" (kept for built-in skills). Rename it (for example "custom.${name}")`;
  }
  return null;
}

/**
 * `web.*` probes that every restricted kind may use even though they are
 * classed `write_external` (they send requests to an external host). The
 * reporters need them to check the deployed URL; their inputs are
 * secret-scanned and egress-checked like every outbound skill.
 * `web.fetch_url` (arbitrary URL, headers and body) is deliberately not
 * here; see `RESTRICTED_KIND_CAPPED_FETCH_SKILL`.
 */
export const RESTRICTED_KIND_NETWORK_PROBES: ReadonlySet<string> = new Set([
  'web.smoke_check',
  'web.screenshot_url',
  'web.lighthouse',
]);

/**
 * `web.fetch_url` reaches a restricted kind only when the lifecycle binds
 * it with a `config.maxUses` cap (a source-checking reviewer opening cited
 * links). Such calls are GET-only, counted against the cap,
 * secret-scanned and egress-checked.
 */
export const RESTRICTED_KIND_CAPPED_FETCH_SKILL = 'web.fetch_url';

/**
 * Restricted kinds and the non-`read` skills each one may still use.
 * A kind not listed here is unrestricted.
 *
 * - QA installs dependencies before it verifies (frozen lockfile; it still
 *   can't edit files or commit).
 * - The post-deploy reporters file what they find as tracker issues. Agent
 *   filed issues always get the proposed label, are capped per run and
 *   deduplicated (see docs/concepts.md#tasks-the-backlog), so a
 *   maintainer decides what becomes work.
 *
 * No restricted kind gets `memory.store`: these kinds read untrusted
 * content (issues, error payloads, deployed pages) and memory is read back
 * by later runs without a review step.
 */
export const RESTRICTED_AGENT_KIND_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Planner: [],
  Reviewer: [],
  Discovery: [],
  PM: [],
  QA: ['build.run_install'],
  DesignReviewer: ['tracker.create_issue'],
  Observation: ['tracker.create_issue'],
  BugTriage: ['tracker.create_issue'],
};

export function isRestrictedAgentKind(kind: string): boolean {
  return Object.prototype.hasOwnProperty.call(RESTRICTED_AGENT_KIND_TOOLS, kind);
}

/**
 * May an agent of `kind` see this skill? `capped` is true when the
 * lifecycle binds the skill with a `config.maxUses` cap.
 */
export function agentKindMayUseSkill(
  kind: string,
  skill: { name: string; sideEffectClass: string },
  opts: { capped?: boolean } = {},
): boolean {
  if (!isRestrictedAgentKind(kind)) return true;
  const extra = RESTRICTED_AGENT_KIND_TOOLS[kind]!;
  if (skill.sideEffectClass === 'read') return true;
  if (PROVIDER_NATIVE_SKILLS.has(skill.name)) return true;
  if (RESTRICTED_KIND_NETWORK_PROBES.has(skill.name)) return true;
  if (extra.includes(skill.name)) return true;
  return skill.name === RESTRICTED_KIND_CAPPED_FETCH_SKILL && opts.capped === true;
}

/**
 * Paths an agent kind may write, for kinds whose job is limited to part of
 * the repo. Enforced by the policy engine on file writes and on the staged
 * diff at commit time: a write elsewhere is refused and the agent carries
 * on. A kind not listed here can write anywhere its other rules allow.
 */
export const AGENT_KIND_WRITABLE_PATHS: Readonly<Record<string, readonly string[]>> = {
  DocWriter: [
    'docs/**',
    'doc/**',
    '**/docs/**',
    '**/*.md',
    '**/*.mdx',
    '**/*.rst',
    '**/*.adoc',
  ],
};

export function agentKindWritablePaths(kind: string): readonly string[] | undefined {
  return Object.prototype.hasOwnProperty.call(AGENT_KIND_WRITABLE_PATHS, kind)
    ? AGENT_KIND_WRITABLE_PATHS[kind]
    : undefined;
}

/**
 * Loop limits for an agent that doesn't set its own. `maxStepsPerRun` is
 * the number of model turns in one agent step; `maxToolCallsPerStep` is the
 * number of tool calls across those turns. Budgets (`budget`, `runBudget`,
 * budget profiles, org caps) still bound spend independently.
 */
export const DEFAULT_MAX_STEPS_PER_RUN = 16;
export const DEFAULT_MAX_TOOL_CALLS_PER_STEP = 40;

export interface LifecycleWarning {
  /** Dot path into the config, e.g. `agents.pm.skills.2`. */
  path: string;
  /**
   * The same path as keys, when a key contains dots (custom skill names
   * like `acme.lookup`), so callers can still find its line.
   */
  segments?: ReadonlyArray<string | number>;
  message: string;
}

type SkillBinding = string | { name: string; config?: Record<string, unknown> };

function bindingName(b: SkillBinding): string {
  return typeof b === 'string' ? b : b.name;
}

function bindingCapped(b: SkillBinding): boolean {
  if (typeof b === 'string') return false;
  const raw = b.config?.maxUses;
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0;
}

/**
 * Non-blocking lifecycle checks: skill bindings the runtime will drop.
 * A lifecycle with warnings still saves and runs; the dropped skills
 * simply never reach the model.
 */
export function lifecycleSkillWarnings(
  cfg: Pick<MergecrewConfig, 'agents' | 'skills'>,
): LifecycleWarning[] {
  const warnings: LifecycleWarning[] = [];
  const custom = cfg.skills ?? {};
  for (const [ref, agent] of Object.entries(cfg.agents ?? {})) {
    (agent.skills ?? []).forEach((binding: SkillBinding, i: number) => {
      const name = bindingName(binding);
      const path = `agents.${ref}.skills.${i}`;
      if (PROVIDER_NATIVE_SKILLS.has(name)) return;
      if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_STOCK_SKILLS, name)) {
        warnings.push({
          path,
          message: `agent "${ref}" binds "${name}", which isn't supported yet (${UNSUPPORTED_STOCK_SKILLS[name]}); it is ignored at run time`,
        });
        return;
      }
      const sideEffectClass = custom[name]?.sideEffectClass ?? STOCK_SKILL_SIDE_EFFECTS[name];
      if (!sideEffectClass) {
        warnings.push({
          path,
          message: `agent "${ref}" binds unknown skill "${name}"; it is ignored at run time (define it under skills: or check the name)`,
        });
        return;
      }
      if (!agentKindMayUseSkill(agent.kind, { name, sideEffectClass }, { capped: bindingCapped(binding) })) {
        const hint =
          name === RESTRICTED_KIND_CAPPED_FETCH_SKILL ? ' unless it is bound with config.maxUses' : '';
        const extra = RESTRICTED_AGENT_KIND_TOOLS[agent.kind] ?? [];
        const allowed = extra.length > 0 ? ` plus ${extra.join(', ')}` : '';
        warnings.push({
          path,
          message: `agent "${ref}" (kind ${agent.kind}) never receives "${name}" (${sideEffectClass})${hint}; ${agent.kind} agents only get read-only tools${allowed}`,
        });
      }
    });
  }
  return warnings;
}

/**
 * Non-blocking checks on custom skill definitions. `authRef` still
 * parses, so existing YAML keeps validating, but no credential is sent
 * yet: a call to a skill that sets it fails with a tool error instead of
 * reaching the endpoint unauthenticated (`http-skill.ts` in
 * `@mergecrew/skills`).
 */
export function customSkillWarnings(cfg: Pick<MergecrewConfig, 'skills'>): LifecycleWarning[] {
  return Object.entries(cfg.skills ?? {})
    .filter(([, def]) => Boolean(def.authRef))
    .map(([name]) => ({
      path: `skills.${name}.authRef`,
      segments: ['skills', name, 'authRef'],
      message: `custom skill "${name}" sets authRef, but auth for custom skills isn't supported yet, so calls to it fail. Remove authRef to call the endpoint without credentials`,
    }));
}

/** Every non-blocking lifecycle check, for editors and the API's save response. */
export function lifecycleWarnings(
  cfg: Pick<MergecrewConfig, 'agents' | 'skills'>,
): LifecycleWarning[] {
  return [...lifecycleSkillWarnings(cfg), ...customSkillWarnings(cfg)];
}
