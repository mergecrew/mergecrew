import { ValidationError, customSkillNameProblem } from '@mergecrew/domain';
import type { AnySkill, SkillDefinition, SkillExecutionContext, SkillResult } from './types.js';
import {
  SkillNotAuthorizedError,
  isHighImpactSkill,
  isProductionEnv,
  type PolicyEngine,
} from './policy-engine.js';
import { assertNoSecretsInValue } from './secret-scanner.js';

export interface SkillExecutorOpts {
  /**
   * Optional policy engine for the per-agent allowlist + signed
   * call-tokens for high-impact skills (#581). Production code wires
   * this with the HMAC engine built from SKILL_SIGNING_KEY.
   */
  policy?: PolicyEngine;
  /**
   * Refuse high-impact skills when no policy engine is configured
   * (fail closed). Defaults to `isProductionEnv()`; dev / test contexts
   * without a signing key keep working.
   */
  requirePolicyForHighImpact?: boolean;
  /**
   * Scan the input of outbound skills (`write_external` /
   * `irreversible` / `net.outbound`) for secret material before
   * executing. Default true.
   */
  scanOutbound?: boolean;
}

/** Skills whose input can leave the platform. */
export function isOutboundSkill(skill: Pick<AnySkill, 'sideEffectClass' | 'capabilities'>): boolean {
  return (
    skill.sideEffectClass === 'write_external' ||
    skill.sideEffectClass === 'irreversible' ||
    (skill.capabilities ?? []).includes('net.outbound')
  );
}

/**
 * Skills that don't run when the project is in dry run: every
 * `irreversible` skill, and every `write_external` one except those
 * marked `runsInDryRun` (a local commit, a read-only fetch). `read` and
 * `write_workspace` skills always run.
 */
export function skippedInDryRun(
  skill: Pick<AnySkill, 'sideEffectClass' | 'runsInDryRun'>,
): boolean {
  if (skill.sideEffectClass === 'irreversible') return true;
  return skill.sideEffectClass === 'write_external' && skill.runsInDryRun !== true;
}

/** What a skill skipped by dry run returns to the model. */
export function dryRunSkippedResult(name: string): SkillResult<DryRunSkippedOutput> {
  return {
    output: {
      skipped: true,
      reason: 'dry_run',
      message: `This project is in dry run, so ${name} was not run and nothing was sent. Carry on without it; the run's changeset records your work.`,
    },
    brief: `dry run: ${name} skipped`,
  };
}

export interface DryRunSkippedOutput {
  skipped: true;
  reason: 'dry_run';
  message: string;
}

export class SkillExecutor {
  private skills = new Map<string, AnySkill>();
  private readonly policy: PolicyEngine | undefined;
  private readonly requirePolicyForHighImpact: boolean;
  private readonly scanOutbound: boolean;

  constructor(opts: SkillExecutorOpts = {}) {
    this.policy = opts.policy;
    this.requirePolicyForHighImpact = opts.requirePolicyForHighImpact ?? isProductionEnv();
    this.scanOutbound = opts.scanOutbound ?? true;
  }

  register(skill: AnySkill): void {
    this.skills.set(skill.name, skill);
  }

  registerAll(skills: AnySkill[]): void {
    for (const s of skills) this.register(s);
  }

  /**
   * Register a custom (mergecrew.yaml) skill without letting it replace a
   * skill that is already registered (the built-in ones) or take a name
   * reserved for built-in skills. Returns why it was refused, or null
   * when it was registered.
   */
  registerCustom(skill: AnySkill): string | null {
    if (this.skills.has(skill.name)) {
      return `custom skill "${skill.name}" has the name of a built-in skill; ignored`;
    }
    const problem = customSkillNameProblem(skill.name);
    if (problem) return `${problem}; ignored`;
    this.register(skill);
    return null;
  }

  has(name: string): boolean {
    return this.skills.has(name);
  }

  get(name: string): AnySkill | undefined {
    return this.skills.get(name);
  }

  list(): AnySkill[] {
    return Array.from(this.skills.values());
  }

  /**
   * Execute a tool call by name. Validates input shape (lightly), enforces a
   * default timeout, and traps any thrown error into a structured result.
   */
  async execute<I = unknown, O = unknown>(
    name: string,
    input: I,
    ctx: SkillExecutionContext,
  ): Promise<SkillResult<O>> {
    const skill = this.skills.get(name) as SkillDefinition<I, O> | undefined;
    if (!skill) {
      throw new ValidationError(`unknown skill: ${name}`);
    }

    // Per-agent-kind allowlist gate (#581 / #554 T-5). Skip when no
    // allowlist is set so old single-agent callers keep working.
    if (this.policy && ctx.allowedSkills !== undefined) {
      if (!this.policy.isAllowed(name, ctx.allowedSkills)) {
        throw new SkillNotAuthorizedError(
          `agent kind "${ctx.agentKind ?? 'unknown'}" is not allowed to call skill "${name}"`,
          { agentKind: ctx.agentKind, skill: name, code: 'not_authorized' },
        );
      }
    }

    // High-impact skill signature gate (#581). Skip when no policy
    // engine is configured (V0). When configured, every high-impact
    // skill must arrive with a verifiable call-token minted by the
    // runner — the LLM cannot mint one because it has no path to the
    // signing key.
    const highImpact = isHighImpactSkill(skill);
    if (!this.policy && highImpact && this.requirePolicyForHighImpact) {
      // Fail closed: production without SKILL_SIGNING_KEY must not run
      // gated skills with the gate silently disabled.
      throw new SkillNotAuthorizedError(
        `high-impact skill "${name}" refused: skill policy engine is not configured (set SKILL_SIGNING_KEY)`,
        { skill: name, code: 'policy_not_configured' },
      );
    }
    if (this.policy && highImpact) {
      const stepId = ctx.agentStepId;
      if (!ctx.callToken || !stepId) {
        throw new SkillNotAuthorizedError(
          `high-impact skill "${name}" requires a signed call-token`,
          { skill: name, code: 'call_token_missing' },
        );
      }
      if (!this.policy.verifyCallToken(ctx.callToken, { stepId, skill: name })) {
        throw new SkillNotAuthorizedError(
          `high-impact skill "${name}" call-token verification failed`,
          { skill: name, code: 'call_token_invalid' },
        );
      }
    }

    // Dry run: nothing leaves the run. Checked after the authorization
    // gates (an agent that may not call the skill is still refused) and
    // returned as a normal result, so the model reads why and carries on.
    if (ctx.dryRun && skippedInDryRun(skill)) {
      ctx.logger.info('skill skipped: dry run', { skill: name });
      return dryRunSkippedResult(name) as SkillResult<O>;
    }

    // Outbound secret scan: anything this skill sends (PR / review /
    // comment text, commit messages, branch names, HTTP bodies and
    // URLs) must not carry credentials or the supervisor's own secrets.
    if (this.scanOutbound && isOutboundSkill(skill)) {
      assertNoSecretsInValue(input, `skill ${name} input`);
    }

    const timeoutMs = skill.timeoutMs ?? 60_000;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);

    // Compose abort signals — caller's abort + our timeout.
    const composed = anySignal([ctx.abortSignal, timeoutController.signal]);

    const childCtx: SkillExecutionContext = { ...ctx, abortSignal: composed };

    try {
      const result = await skill.execute(input, childCtx);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  const c = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      c.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => c.abort(s.reason), { once: true });
  }
  return c.signal;
}
