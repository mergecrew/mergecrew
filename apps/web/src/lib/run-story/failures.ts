/**
 * Plain-language explanations for the failure reasons the orchestrator
 * and runner record on agent steps and runs. Each rule gives what
 * happened and, when there is one, the likely fix. Unknown reasons fall
 * back to the raw text so nothing is hidden.
 */

export interface FailureExplanation {
  /** What happened, in one sentence. */
  title: string;
  /** What to try next. */
  fix: string | null;
  /** The recorded reason, for the "details" disclosure. */
  raw: string;
}

interface Rule {
  test: RegExp;
  title: string | ((m: RegExpExecArray) => string);
  fix: string | null;
}

const BUDGET_FIX =
  'Split the task into smaller pieces, or raise the limit in the budget profile for this kind of task.';

const RULES: Rule[] = [
  {
    test: /^tool_call_budget_exhausted/,
    title: 'Ran out of tool calls before it finished.',
    fix: BUDGET_FIX,
  },
  {
    test: /^step_iteration_budget_exhausted/,
    title: 'Ran out of model turns before it finished.',
    fix: BUDGET_FIX,
  },
  {
    test: /^(tokens|token_budget_exhausted|step_token_budget_exhausted)$/,
    title: 'Hit its token budget before it finished.',
    fix: BUDGET_FIX,
  },
  {
    test: /^run_budget_exhausted/,
    title: 'Budget cap reached: the run stopped at its spending cap.',
    fix: 'Raise the cap you set when starting the run (or the budget profile’s run cap), or split the task.',
  },
  {
    test: /^(org daily budget exhausted|org_daily_budget_exhausted)/i,
    title: 'The organization reached its daily spending cap.',
    fix: 'Raise the daily cap in the organization settings, or wait until the budget resets tomorrow.',
  },
  {
    test: /^(org_spend_limit_reached|org monthly cap|org_monthly_cap_exceeded)/i,
    title: 'The organization reached its monthly spend limit.',
    fix: 'An admin can raise or turn off the monthly spend limit in the organization settings. Otherwise it resets on the 1st (UTC).',
  },
  {
    test: /^clone_failed/,
    title: "Couldn't download the repository.",
    fix: 'Check that the GitHub App still has access to the repository, then run again.',
  },
  {
    test: /^gate on (.+?) \(operator closed\)/,
    title: (m) => `Stopped for approval (${m[1]}) and an operator declined it.`,
    fix: 'Run it again with a task that avoids the protected files, or approve it next time.',
  },
  {
    test: /^gate_(rejected|declined|closed|expired)/,
    title: 'Stopped for approval and it was not approved.',
    fix: null,
  },
  {
    test: /^runner_not_configured/,
    title: 'No runner is set up to run agents for this organization.',
    fix: 'Set up a runner in the organization settings.',
  },
  {
    test: /^runner_dead/,
    title: 'The machine running the agent stopped responding.',
    fix: 'This is usually a crash or restart. Run it again.',
  },
  {
    test: /^runner_threw/,
    title: 'The runner hit an internal error.',
    fix: 'Run it again. If it keeps happening, report it with the details below.',
  },
  {
    // Out of credit is matched before rate limits: OpenAI sends it as a 429.
    // Anthropic's low-balance error is a plain 400, so its text is matched here.
    test: /^provider_out_of_credit|credit balance is too low/i,
    title: 'The AI provider account is out of credit.',
    fix: 'Add credit or check billing with the provider, or put a model from another provider first in the LLM profile. Then run it again.',
  },
  {
    test: /^rate_limit_retries_exhausted/,
    title: 'The AI provider kept rate-limiting the request, so the step stopped retrying.',
    fix: 'Raise your provider tier or put a model from another provider first in the LLM profile, then run it again.',
  },
  {
    test: /rate.?limit|\b429\b/i,
    title: 'The AI provider rate-limited the request.',
    fix: 'Wait a few minutes and run it again.',
  },
  {
    test: /invalid_request_error|^[45]\d\d\s*\{/,
    title: 'The AI provider rejected a request.',
    fix: 'This is usually temporary. Run it again; if it repeats, report it with the details below.',
  },
  {
    test: /^outbound_secret/,
    title: 'Blocked because a secret was about to leave the sandbox.',
    fix: 'Check the step for credentials in tool inputs before running it again.',
  },
  {
    test: /^spec_gap/,
    title: 'The task was too vague or too big to plan.',
    fix: 'Rewrite the task with more detail, or split it into smaller tasks.',
  },
  {
    test: /^(run_cancelled|cancelled)/,
    title: 'The run was cancelled.',
    fix: null,
  },
  {
    test: /^blast_radius/,
    title: 'The change was bigger than this project allows.',
    fix: 'Split the task, or raise the blast-radius limits in the project settings.',
  },
];

export function explainFailure(reason: string | null | undefined): FailureExplanation | null {
  if (!reason || !reason.trim()) return null;
  const raw = reason.trim();
  for (const r of RULES) {
    const m = r.test.exec(raw);
    if (m) return { title: typeof r.title === 'function' ? r.title(m) : r.title, fix: r.fix, raw };
  }
  const short = raw.split('\n')[0]!.replace(/_/g, ' ');
  return {
    title: `Failed: ${short.length > 160 ? `${short.slice(0, 159)}…` : short}`,
    fix: null,
    raw,
  };
}
