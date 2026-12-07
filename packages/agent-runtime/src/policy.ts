import {
  DEPLOY_SENSITIVE_CATEGORIES,
  PATH_RULES,
  matchPathRule,
  type GateReason,
} from '@mergecrew/domain';
import { isGitMetadataPath } from '@mergecrew/skills';

/**
 * Lightweight glob match — supports `*`, `**`, and `?`. Sufficient for
 * path-pattern policy enforcement; we don't need brace expansion or
 * extglobs in V1.
 */
export function minimatch(input: string, pattern: string, _opts?: { dot?: boolean }): boolean {
  const re = globToRegExp(pattern);
  return re.test(input);
}

function globToRegExp(glob: string): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          // `**/` matches zero or more whole leading segments.
          re += '(?:.*/)?';
          i++;
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re);
}

export interface PolicyContext {
  agentDoNotTouch: string[];
  /**
   * When set, the only paths this agent may write (a DocWriter is limited
   * to docs). A write or staged change elsewhere is refused like a
   * do-not-touch path. From `agentKindWritablePaths` in @mergecrew/domain.
   */
  agentWritablePaths?: readonly string[];
  projectSensitivePatterns: string[];
  projectHardBlocked: string[];
  /**
   * Ground truth for the commit gate: returns the paths that are
   * actually staged for the next commit (the runner wires this to
   * `git add -A && git diff --cached --name-only` under the safe-git
   * wrapper). When set, agent-supplied `paths` on `repo.git.commit` are
   * ignored. Errors fail closed.
   */
  stagedPathsProvider?: () => Promise<string[]>;
  /**
   * Skills an agent may never call from the loop (production promotion
   * is human-only). Defaults to `IRREVERSIBLE_AGENT_SKILLS`.
   */
  irreversibleSkills?: readonly string[];
}

export interface PolicyDecision {
  ok: boolean;
  reason?: GateReason;
  detail?: string;
  hard?: boolean; // hard means: cannot be approved away.
  /**
   * Refuse just this call and tell the agent why; the step keeps going.
   * Used for the agent's own do-not-touch list: the agent should leave
   * the path alone, not stall the run on a human gate or fail the step.
   */
  refuse?: boolean;
}

/**
 * Built-in rules come from the path-rule table in @mergecrew/domain
 * (`PATH_RULES`), matched with picomatch. Project and agent globs
 * (`projectSensitivePatterns`, `projectHardBlocked`, `agentDoNotTouch`)
 * use `minimatch` above.
 */

/**
 * Changes to these paths alter what runs in CI / deploy pipelines (and
 * therefore what gets the tenant's deploy secrets) or the infra itself.
 * An agent's write needs a human approval, and the runner never
 * auto-deploys a changeset that touches one.
 */
export const DEFAULT_SENSITIVE_PATHS: readonly string[] = PATH_RULES.filter((r) =>
  DEPLOY_SENSITIVE_CATEGORIES.includes(r.category),
).map((r) => r.glob);

/** Never committable / writable by an agent, regardless of approval. */
export const DEFAULT_HARD_BLOCKED: readonly string[] = PATH_RULES.filter((r) => r.level === 'secret').map(
  (r) => r.glob,
);

/** Skills the agent loop refuses outright. */
export const IRREVERSIBLE_AGENT_SKILLS: readonly string[] = ['deploy.prod'];

/** True when any path matches a default CI / deploy / infra pattern. */
export function touchesDeploySensitivePaths(paths: readonly string[]): string[] {
  return paths.filter((p) => matchPathRule(normalizeRel(p), { categories: DEPLOY_SENSITIVE_CATEGORIES }));
}

export class PolicyEngine {
  constructor(private ctx: PolicyContext) {}

  /**
   * Synchronous decision from the call's declared intent (skill name +
   * args). For `repo.git.commit` prefer `checkCall`, which evaluates the
   * real staged diff.
   */
  check(skillName: string, input: unknown): PolicyDecision {
    const irreversible = this.ctx.irreversibleSkills ?? IRREVERSIBLE_AGENT_SKILLS;
    if (irreversible.includes(skillName)) {
      return {
        ok: false,
        reason: 'production_promote',
        detail: `${skillName} is not callable by agents; production promotion is human-only`,
        hard: true,
      };
    }
    return this.evaluatePaths(pathsFromInput(skillName, input));
  }

  /**
   * Async decision used by the agent loop. For commits, gates on the
   * paths that are actually staged — an agent cannot under-declare.
   */
  async checkCall(skillName: string, input: unknown): Promise<PolicyDecision> {
    const sync = this.check(skillName, input);
    if (!sync.ok) return sync;
    if (skillName === 'repo.git.commit' && this.ctx.stagedPathsProvider) {
      let staged: string[];
      try {
        staged = await this.ctx.stagedPathsProvider();
      } catch (err) {
        return {
          ok: false,
          reason: 'sensitive_path',
          detail: `could not compute the staged diff: ${(err as Error)?.message ?? String(err)}`,
          hard: true,
        };
      }
      return this.evaluatePaths(staged);
    }
    return sync;
  }

  /**
   * Hard-block-only check (no approvable gates) — used inside the
   * commit itself, right before the commit object is written.
   */
  hardBlockedPaths(paths: readonly string[]): string[] {
    return paths.filter((p) => this.hardBlockedBy(p) !== null);
  }

  /** The built-in or project hard block that `p` hits, or null. */
  private hardBlockedBy(p: string): string | null {
    if (isGitMetadataPath(p)) return 'git metadata';
    const builtin = matchPathRule(normalizeRel(p), { levels: ['secret'] });
    if (builtin) return builtin.glob;
    return this.ctx.projectHardBlocked.find((pat) => minimatch(p, pat, { dot: true })) ?? null;
  }

  evaluatePaths(rawWritten: readonly string[]): PolicyDecision {
    if (rawWritten.length === 0) return { ok: true };

    // Every rule below matches the path the write actually lands on:
    // `docs/../src/x.ts` is judged as `src/x.ts`. A path that resolves
    // outside the workspace is never acceptable.
    const written = rawWritten.map(normalizeRel);
    for (let i = 0; i < written.length; i++) {
      const p = written[i]!;
      if (p === '' || p === '..' || p.startsWith('../')) {
        return {
          ok: false,
          reason: 'sensitive_path',
          detail: `${rawWritten[i]} resolves outside the workspace`,
          hard: true,
        };
      }
    }

    for (const p of written) {
      if (isGitMetadataPath(p)) {
        return { ok: false, reason: 'sensitive_path', detail: `${p} is git metadata`, hard: true };
      }
      // Hard blocks first: secrets, keys and credentials never reach a commit.
      const hard = this.hardBlockedBy(p);
      if (hard) {
        return { ok: false, reason: 'sensitive_path', detail: `${p} matches hard-block ${hard}`, hard: true };
      }
    }

    const writable = this.ctx.agentWritablePaths;
    if (writable && writable.length > 0) {
      for (const p of written) {
        if (!writable.some((pat) => minimatch(p, pat, { dot: true }))) {
          return {
            ok: false,
            reason: 'sensitive_path',
            detail: `${p} is outside the paths this agent may write (${writable.join(', ')})`,
            refuse: true,
          };
        }
      }
    }

    for (const p of written) {
      for (const pat of this.ctx.agentDoNotTouch) {
        if (minimatch(p, pat, { dot: true })) {
          return { ok: false, reason: 'sensitive_path', detail: `${p} matches agent do-not-touch ${pat}`, refuse: true };
        }
      }
    }

    for (const p of written) {
      for (const pat of this.ctx.projectSensitivePatterns) {
        if (minimatch(p, pat, { dot: true })) {
          return { ok: false, reason: 'sensitive_path', detail: `${p} matches project sensitive ${pat}` };
        }
      }
    }

    for (const p of written) {
      const r = matchPathRule(p, { levels: ['review'] });
      if (r) return { ok: false, reason: r.reason, detail: `${p} flagged by heuristic ${r.glob}` };
    }

    return { ok: true };
  }
}

function pathsFromInput(skillName: string, input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const i = input as any;
  if (skillName === 'repo.write_file' || skillName === 'repo.edit_file') {
    return typeof i.path === 'string' ? [normalizeRel(i.path)] : [];
  }
  // Deleting or moving a file changes it like a write: every path it
  // touches (both ends of a move) goes through the same rules.
  if (skillName === 'repo.delete_file') {
    const all = [i.path, ...(Array.isArray(i.paths) ? i.paths : [])];
    return all
      .filter((p: unknown): p is string => typeof p === 'string' && p.length > 0)
      .map(normalizeRel);
  }
  if (skillName === 'repo.move_file') {
    return [i.from, i.to]
      .filter((p: unknown): p is string => typeof p === 'string' && p.length > 0)
      .map(normalizeRel);
  }
  if (skillName === 'repo.read_file' || skillName === 'repo.list_paths' || skillName === 'repo.search') {
    return [];
  }
  if (skillName === 'repo.git.commit') {
    // Declared paths only matter when no staged-diff provider is wired
    // (`checkCall` replaces them with the real staged set).
    return Array.isArray(i.paths) ? i.paths.filter((p: any) => typeof p === 'string').map(normalizeRel) : [];
  }
  return [];
}

/**
 * Lexically normalise a workspace-relative path the way the filesystem
 * will resolve it: `./a//b` → `a/b`, `docs/../src/x.ts` → `src/x.ts`,
 * backslashes as separators. A path that climbs above the workspace
 * keeps its leading `..` segments (`a/../../x` → `../x`) so callers can
 * refuse it. Rules are matched against the result, so neither `./` nor
 * `..` can be used to dodge a pattern.
 */
export function normalizeRel(p: string): string {
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push('..');
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}
