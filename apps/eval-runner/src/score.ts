/**
 * How each fixture's reply is scored (#1075). Each case is still one
 * model call, not the agent loop; what the reply is checked against
 * depends on the fixture:
 *
 *   - `diff`: end-to-end and coder fixtures. The reply is a unified diff,
 *     compared with `expected.diff` (`compareSnapshot`).
 *   - `plan`: planner fixtures. The reply is a plan in the planner's
 *     format; it passes when its "Files to touch" section lists every
 *     `expectedFiles` entry and "Files NOT to touch" lists none of them.
 *   - `verdict`: reviewer fixtures. The reply carries a reviewer verdict
 *     (`VERDICT: approve | request_changes`); it passes when the verdict
 *     matches `expectedVerdict`.
 *
 * Plans and verdicts are parsed with the same functions the runner uses
 * on real planner and reviewer steps.
 */
import { parsePlanPaths, parseReviewerVerdict } from '@mergecrew/agent-runtime';
import type { FixtureManifest } from '@mergecrew/eval-fixtures';

export type FixtureScoring = 'diff' | 'plan' | 'verdict';

export interface CaseScore {
  pass: boolean;
  /** Why the case failed; undefined on a pass. */
  detail?: string;
}

export function scoringFor(manifest: Pick<FixtureManifest, 'kind' | 'agentKind'>): FixtureScoring {
  if (manifest.kind === 'agent' && manifest.agentKind === 'planner') return 'plan';
  if (manifest.kind === 'agent' && manifest.agentKind === 'reviewer') return 'verdict';
  return 'diff';
}

/** `./src/a.ts`, `` `src/a.ts` `` and `src/a.ts:` all name `src/a.ts`. */
function normalizePath(p: string): string {
  return p
    .trim()
    .replace(/^[`'"*]+|[`'"*,:;]+$/g, '')
    .replace(/^\.\//, '');
}

export function scorePlan(reply: string, expectedFiles: string[]): CaseScore {
  if (!reply.trim()) return { pass: false, detail: 'empty plan' };
  const plan = parsePlanPaths(reply);
  if (!plan) return { pass: false, detail: 'no "Files to touch" section in the plan' };
  const toTouch = new Set(plan.filesToTouch.map(normalizePath));
  const notToTouch = new Set(plan.filesNotToTouch.map(normalizePath));
  const problems: string[] = [];
  for (const f of expectedFiles.map(normalizePath)) {
    if (notToTouch.has(f)) problems.push(`plan says not to touch ${f}`);
    else if (!toTouch.has(f)) problems.push(`plan doesn't list ${f} under "Files to touch"`);
  }
  return problems.length ? { pass: false, detail: problems.join('; ') } : { pass: true };
}

export function scoreReview(
  reply: string,
  expectedVerdict: 'approve' | 'request_changes' | undefined,
): CaseScore {
  if (!expectedVerdict) return { pass: false, detail: 'fixture has no expectedVerdict' };
  const parsed = parseReviewerVerdict(reply);
  if (!parsed) return { pass: false, detail: 'no reviewer verdict found in the reply' };
  if (parsed.verdict !== expectedVerdict) {
    return { pass: false, detail: `verdict ${parsed.verdict}, expected ${expectedVerdict}` };
  }
  return { pass: true };
}
