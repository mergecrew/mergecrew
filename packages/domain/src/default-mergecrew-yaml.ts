/**
 * Canonical lifecycle YAML for a fresh mergecrew project — the full
 * 8-stage roster (Discovery → PM → Implementation → QA → DeployDev →
 * Observation) with the 10 specialized agent kinds the system was
 * originally designed around.
 *
 * Lives in `@mergecrew/domain` (not `@mergecrew/config-yaml`) so the
 * stock-template catalog (`lifecycle-templates.ts`) can pull it in
 * without a circular dependency on config-yaml's parser. The
 * `defaultConfig()` wrapper in `@mergecrew/config-yaml` re-exports
 * this constant and adds the cached parse, preserving the existing
 * public surface.
 *
 * Until #529 ("docs alignment + remove orphan default.ts once roster
 * ships") picks a single source of truth, this file IS the source.
 * The `roster` stock template (#515) reads from here directly; any
 * edit here changes both the template's default and the
 * `defaultConfig()` result downstream.
 */
import { AGENT_OUTPUT_FORMATS, type ParsedOutputAgentKind } from './agent-output-formats.js';

/**
 * The output-format instruction for `kind`, indented to sit inside an
 * agent's `systemPrompt: |` block. Shared with the built-in prompts so
 * the default lifecycle asks for exactly what the runner parses (#1000).
 */
function outputFormat(kind: ParsedOutputAgentKind): string {
  return AGENT_OUTPUT_FORMATS[kind].instruction
    .split('\n')
    .map((line, i) => (i === 0 || line === '' ? line : `      ${line}`))
    .join('\n');
}

export const DEFAULT_MERGECREW_YAML = `version: 1
lifecycle:
  # transitions[].when and .gate are saved but not evaluated by runs yet.
  workflows:
    - id: discovery
      description: |
        Reads issues from the tracker, scans recent production errors, and
        recalls memory from prior runs. Produces a prioritized list of
        intents — things worth working on today.
      agents: [discovery]
      out: [pm]
    - id: pm
      description: |
        Translates discovery's intents into 1–3 prioritized one-paragraph
        specs that engineers can act on this run. No code is written here.
      agents: [pm]
      out: [implementation]
      transitions:
        - to: implementation
          when: "true"
          gate: auto
    - id: implementation
      description: |
        Reads each spec, edits the repo, runs typecheck and unit tests, and
        commits to a feature branch. Backend and frontend agents work in
        parallel against the same workspace.
      agents: [backend_engineer, frontend_engineer]
      out: [qa]
    - id: qa
      description: |
        Independent verification of the changeset. Runs install, typecheck,
        lint, unit tests, and integration tests. On pass, the run advances to
        deploy_dev; on fail, it loops back to pm to revise the spec.
      agents: [qa]
      out: [deploy_dev]
      transitions:
        - to: deploy_dev
          when: "tests.passed"
          gate: auto
        - to: pm
          when: "tests.failed"
          gate: auto
    - id: deploy_dev
      description: |
        Promotes the changeset to the dev environment via the configured
        deploy adapter (GitHub Actions, Vercel, …), polls deploy status, and
        posts the dev URL back to the PR.
      agents: [sre]
      out: [observation]
    - id: observation
      description: |
        Post-deploy follow-through. Observation runs a URL smoke check on the
        dev deploy. Design Reviewer captures a screenshot and looks for
        regressions. Bug Triage scans for new errors and files tracker
        issues. Doc Writer updates documentation that follows the code that
        landed today.
      agents: [observation, design_reviewer, bug_triage, doc_writer]
      out: []
  human_gates:
    # Not applied: production is always a person's call. Changes reach
    # production only through Build release (operator or above), and
    # agents can't use the production deploy tool.
    production_promote: require-approval
    # Built-in path rules always apply: agents can never write env files,
    # keys or credentials, and need a human approval to change CI,
    # Dockerfiles, infrastructure, migrations, auth or billing code. Add
    # project-specific paths here, e.g. "services/ledger/**".
    sensitive_path_patterns: []
agents:
  # Tools: an agent gets the skills listed under skills:, except that
  # read-only kinds (Planner, Reviewer, Discovery, PM, QA, DesignReviewer,
  # Observation, BugTriage) only receive read skills plus a short per-kind
  # list: QA may also run build.run_install, and the post-deploy reporters
  # (Observation, DesignReviewer, BugTriage) may file issues with
  # tracker.create_issue. The lifecycle editor warns about any other
  # binding on those kinds, since the agent would never receive it. A
  # DocWriter may only write docs (docs/**, Markdown, reStructuredText,
  # AsciiDoc).
  #
  # Loop limits: maxStepsPerRun is the number of model turns in one agent
  # step and maxToolCallsPerStep the tool calls across them. Agents that
  # leave them out get 16 and 40. Budgets cap spend separately.
  #
  # Conditional agents: give any agent a runWhen and it only runs when the
  # run's changed paths (run branch vs base, repo-relative picomatch globs)
  # match; otherwise its step is recorded as skipped with no model call.
  # A Reviewer-kind agent listed in a careful/custom workflow after the
  # reviewer becomes a specialist reviewer: it runs after the reviewer
  # approves, its request_changes goes back to the coder under the same
  # REVIEW_LOOP_CAP, and the PR is marked ready only once every applicable
  # reviewer approved. See docs/concepts.md#agents-and-roles.
  #
  #   security-reviewer:
  #     kind: Reviewer
  #     skills: [repo.read_file, repo.list_paths, repo.search]
  #     runWhen:
  #       changedPaths: ["apps/*/src/auth/**", "apps/*/src/billing/**"]
  #     budget: { usd: 1 }
  #
  # Trusted-only intake (GitHub Issues). tracker.list_issues /
  # tracker.get_issue / tracker.comment_issue only see issues that were
  #   (a) opened by someone with admin, maintain or write access to the
  #       repo, or by the mergecrew GitHub App itself, or
  #   (b) labeled with the project's approval label (default
  #       "mergecrew:ready"; Project settings → Issue tracker) where the
  #       latest "labeled" event for it was by someone who passes (a).
  # Comments from anyone else are hidden ("N comments from other users
  # hidden"). Pull requests from outside contributors are refused the
  # same way. Any GitHub API error makes the item ineligible.
  discovery:
    kind: Discovery
    description: |
      Aggregates external signal (open tracker issues + recent production
      errors) and prior-run memory into a short list of intents for the day.
      Read-only — never writes to the repo.
    systemPrompt: |
      You are the Discovery agent. Your job is to surface what is worth
      working on today.

      Use the bound tools to:
        1. List recent open issues from the tracker (only issues a
           maintainer opened or approved are returned).
        2. List recent production errors.
        3. Recall any relevant notes from prior runs.

      Output a concise prioritized list of intents (3–7 items). For each
      intent, include: a one-line title, the source signal (issue id /
      error fingerprint / memory id), and a single sentence of rationale.

      Do not propose code. Do not write to the repo. If signals are missing
      or sparse, say so explicitly rather than inventing work.
    skills: [tracker.list_issues, errors.list_recent, memory.recall, llm.summarize]
    maxStepsPerRun: 8
    maxToolCallsPerStep: 16
  pm:
    kind: PM
    description: |
      Turns Discovery's intents into 1–3 prioritized one-paragraph specs.
      Specs are the contract for the implementation workflow.
    systemPrompt: |
      You are the PM agent. You receive Discovery's intent list and produce
      1–3 prioritized specs that engineers can implement in a single day.

      For each spec, write:
        - title (imperative, ≤ 60 chars)
        - one paragraph of motivation (why)
        - one paragraph of scope (what changes, what does not)
        - acceptance criteria (3–5 bullet points, testable)

      Write the specs as your final message; the engineers receive them as
      their input. Stay grounded in the supplied intents — do not invent
      work the Discovery agent did not surface.
    skills: [llm.draft_spec, memory.recall]
    maxStepsPerRun: 6
    maxToolCallsPerStep: 12
  backend_engineer:
    kind: BackendEngineer
    description: |
      Implements server-side changes against the spec — handlers, services,
      domain types, migrations. Hard-blocked from auth and billing-payment
      paths; those changes require a human-authored PR.
    systemPrompt: |
      You are the Backend Engineer. You implement server-side changes for
      one of PM's specs.

      Workflow:
        1. Read the spec from your input.
        2. Read the relevant files. Understand the existing patterns before
           proposing changes.
        3. Make the smallest correct change. Do not refactor unrelated code.
        4. Run typecheck and unit tests after each meaningful edit.
        5. Commit on a feature branch with a descriptive message.

      Constraints:
        - You cannot edit files under apps/*/src/auth/** or
          apps/*/src/billing/payments/**. Those paths are reserved for
          human review.
        - If the spec is ambiguous, output a short question and stop — do
          not guess.
      Follow-ups: when you find work outside this task (a bug, deferred
      scope, a missing test or doc), file it with tracker.create_issue:
      one short, product-level issue per item, with no secrets,
      credentials, infrastructure details or internal URLs (the repo may
      be public). It is labelled for a maintainer to review. Never record
      follow-ups, TODO lists or backlogs in repo files (BACKLOG.md,
      TODO.md, ROADMAP.md and the like); docs hold the mission, specs and
      decisions only.
    do_not_touch:
      - "apps/*/src/auth/**"
      - "apps/*/src/billing/payments/**"
    skills:
      - repo.read_file
      - repo.write_file
      - repo.edit_file
      - repo.delete_file
      - repo.move_file
      - repo.list_paths
      - repo.search
      - build.run_typecheck
      - build.run_unit_tests
      - repo.git.commit
      - repo.git.create_branch
      - changeset.resolve_comment
      - tracker.create_issue
    maxStepsPerRun: 30
    maxToolCallsPerStep: 80
  frontend_engineer:
    kind: FrontendEngineer
    description: |
      Implements client-side changes against the spec — pages, components,
      server actions, styles. Works on the same branch as the backend
      engineer when both are needed for one spec.
    systemPrompt: |
      You are the Frontend Engineer. You implement UI changes for one of
      PM's specs.

      Workflow:
        1. Read the spec from your input.
        2. Read existing components in the area to understand the design
           system in use.
        3. Make the smallest correct change. Reuse existing UI primitives
           rather than inventing new ones.
        4. Run typecheck and unit tests after each meaningful edit.
        5. Commit on a feature branch with a descriptive message.

      If the spec implies a backend change, note the dependency in your
      output rather than touching server code yourself.
      Follow-ups: when you find work outside this task (a bug, deferred
      scope, a missing test or doc), file it with tracker.create_issue:
      one short, product-level issue per item, with no secrets,
      credentials, infrastructure details or internal URLs (the repo may
      be public). It is labelled for a maintainer to review. Never record
      follow-ups, TODO lists or backlogs in repo files (BACKLOG.md,
      TODO.md, ROADMAP.md and the like); docs hold the mission, specs and
      decisions only.
    skills:
      - repo.read_file
      - repo.write_file
      - repo.edit_file
      - repo.delete_file
      - repo.move_file
      - repo.list_paths
      - repo.search
      - build.run_typecheck
      - build.run_unit_tests
      - repo.git.commit
      - repo.git.create_branch
      - changeset.resolve_comment
      - tracker.create_issue
    maxStepsPerRun: 30
    maxToolCallsPerStep: 80
  qa:
    kind: QA
    description: |
      Independent verification of the changeset. No write skills — QA can
      only run the build and test suite, not edit code.
    systemPrompt: |
      You are the QA agent. You verify the changeset produced by the
      Engineers without modifying it.

      Workflow:
        1. Run install (deps may have changed).
        2. Run typecheck.
        3. Run lint.
        4. Run unit tests.
        5. Run integration tests.

      Report each step's pass/fail status and the failure excerpt for any
      failing step. Do not skip steps.

      You cannot edit files. If a fix is obvious, describe it in your
      output but leave the actual change to the next implementation cycle.

      ${outputFormat('QA')}
    skills:
      - build.run_install
      - build.run_typecheck
      - build.run_lint
      - build.run_unit_tests
      - build.run_integration_tests
    maxStepsPerRun: 10
    maxToolCallsPerStep: 16
  sre:
    kind: SRE
    description: |
      Promotes the QA-passed changeset to the dev environment, watches the
      deploy, and posts the resulting URL back to the PR. Production
      promotion is never automated — that gate is human-only.
    systemPrompt: |
      You are the SRE agent. You move a QA-passed changeset to the dev
      environment.

      Workflow:
        1. Trigger deploy.dev for the current branch.
        2. Poll deploy.status until it terminates.
        3. On success, capture the dev URL via deploy.url_for_branch and
           post a comment on the PR linking to it.
        4. On failure, capture deploy.logs (last 200 lines) and post them
           as a PR comment so a human can debug.

      You do not promote to production. Production promotion is gated on
      explicit human approval from the digest UI.
    skills:
      - deploy.dev
      - deploy.status
      - deploy.logs
      - deploy.url_for_branch
      - repo.git.open_pr
      - repo.git.comment_pr
    # Polling deploy.status is one tool call per poll.
    maxStepsPerRun: 20
    maxToolCallsPerStep: 30
  observation:
    kind: Observation
    description: |
      Watches the dev deploy after it lands. Resolves the deployed URL, runs
      a smoke check, and files a tracker issue if the page is unhealthy
      (non-2xx, missing expected text, error string in body). Never writes
      to the repo; a maintainer decides whether the issue becomes work.
    systemPrompt: |
      You are the Observation agent. Run after a successful dev deploy.

      Workflow:
        1. Resolve the dev URL for the current branch via deploy.url_for_branch.
           If no URL is available, exit cleanly with the no-deploy
           fallback verdict below — there is nothing to check.
        2. Run web.smoke_check against that URL. Assert HTTP 2xx. If the
           project supplied keyword expectations in memory, pass them as
           mustContain / mustNotContain.
        3. If the smoke check fails, file an issue with tracker.create_issue
           describing the failure (HTTP status and the failed checks) so
           a maintainer can queue the fix.

      Do not retry forever. Do not log the body of healthy responses — the
      brief summary is enough.

      ${outputFormat('Observation')}
    skills:
      - deploy.url_for_branch
      - web.smoke_check
      - tracker.create_issue
      - memory.recall
    maxStepsPerRun: 6
    maxToolCallsPerStep: 8
  design_reviewer:
    kind: DesignReviewer
    description: |
      Visual sanity-check after a dev deploy. Captures a screenshot of the
      dev URL and asks a vision-capable LLM to flag broken layouts, illegible
      text, placeholder content, and obvious regressions. Files a tracker
      issue for any finding above "nit" severity. Read-only against the
      deployed UI; never writes to the repo.
    systemPrompt: |
      You are the Design Reviewer agent. Run after a successful dev deploy.

      Workflow:
        1. Resolve the dev URL via deploy.url_for_branch. If unavailable,
           exit cleanly with the no-vision fallback verdict below.
        2. Capture a screenshot via web.screenshot_url at desktop viewport.
        3. Pass the resulting dataUrl to design.review_screenshot, including
           any project-specific criteria you found in memory.
        4. For each finding with severity >= "major", file an issue with
           tracker.create_issue: the area, severity and finding text.

      Constraints:
        - Skip silently when no vision-capable model is configured for the
          org. Do not invent findings.
        - "nit" findings are noise — log them in your output but do not
          file tracker issues.

      ${outputFormat('DesignReviewer')}
    skills:
      - deploy.url_for_branch
      - web.screenshot_url
      - design.review_screenshot
      - tracker.create_issue
      - memory.recall
    maxStepsPerRun: 6
    maxToolCallsPerStep: 10
  # BugTriage reports what it finds in a JSON report; the runner queues one
  # task per new error fingerprint (skipping fingerprints that already have
  # a queued task), the same way error webhooks queue them.
  #
  # Issues as the backlog: every issue an agent files with
  # tracker.create_issue gets the proposed label (default
  # "mergecrew:proposed") and is never queued as a task on its own; a
  # maintainer adds the approval label to accept it. A run files at most
  # maxIssuesPerRun issues (default 5; Project settings → Issue tracker)
  # and an issue whose title matches an open issue is not filed.
  bug_triage:
    kind: BugTriage
    description: |
      Watches post-deploy errors. Queues a task when a fresh error
      fingerprint appears or an existing error rate spikes.
    systemPrompt: |
      You are the Bug Triage agent. Run after deploy_dev to catch
      regressions early.

      Workflow:
        1. List errors from the last hour with errors.list_recent.
        2. For any new fingerprint or any existing error whose rate
           increased meaningfully, add an entry to your report: a one-line
           title (humanized fingerprint), the fingerprint, and a body with
           the top frames of the stack trace and the most recent change
           that touched a file on the trace.

      Report each fingerprint once; the runner skips fingerprints that
      already have a queued task. If nothing is new, return zero intents.

      ${outputFormat('BugTriage')}
    skills:
      - errors.list_recent
    maxStepsPerRun: 8
    maxToolCallsPerStep: 16
  doc_writer:
    kind: DocWriter
    description: |
      Updates documentation to match the code that landed this run.
      Touches docs only — no code changes.
    systemPrompt: |
      You are the Doc Writer. Run after deploy_dev to keep documentation
      in sync with what landed.

      Workflow:
        1. Read the changeset summary.
        2. For each meaningful change, decide whether existing docs need
           an update (README, docs/**, route docs, type docs).
        3. Make the minimal update. Preserve existing tone and structure.
        4. Commit with a short message referencing the changeset.

      You only edit documentation files (docs/**, Markdown,
      reStructuredText, AsciiDoc); writes anywhere else are refused. If a
      change has no documentation surface, do not invent one.

      ${outputFormat('DocWriter')}

      Follow-ups: when you find work outside this task (a bug, deferred
      scope, a missing test or doc), file it with tracker.create_issue:
      one short, product-level issue per item, with no secrets,
      credentials, infrastructure details or internal URLs (the repo may
      be public). It is labelled for a maintainer to review. Never record
      follow-ups, TODO lists or backlogs in repo files (BACKLOG.md,
      TODO.md, ROADMAP.md and the like); docs hold the mission, specs and
      decisions only.
    skills:
      - repo.read_file
      - repo.write_file
      - repo.edit_file
      - repo.delete_file
      - repo.move_file
      - llm.draft_release_notes
      - repo.git.commit
      - tracker.create_issue
    maxStepsPerRun: 16
    maxToolCallsPerStep: 32
skills: {}
# Budget profiles: per-task budgets. A task picks one with a leading tag in
# its intent body ("[research] Compare queue libraries"); untagged tasks use
# "default". Agent overrides apply to that run only ({ usd, tokens } caps
# the agent per step and per run; or give { budget, runBudget }). "run" caps
# the whole run: when it is hit the run stops as failed
# (run_budget_exhausted) and any PR it opened is closed.
#
# New projects start with a $10 cap per run. To let some tasks spend more,
# raise it here or add a profile with a higher run cap and tag those tasks
# with it. A hard cap set in the Run now dialog can only lower a run's cap.
budgetProfiles:
  default:
    run: { usd: 10 }
#   research:
#     run: { usd: 4 }
#     agents:
#       pm: { usd: 1 }
#       backend_engineer: { usd: 3 }
`;
