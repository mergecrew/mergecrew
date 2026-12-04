# Multi-agent specialization

V1 ran one monolithic agent per workflow node — that agent planned, coded, and self-reviewed in a single LangGraph loop. V2.ad splits that into three specialized agents that hand off via a graph: **planner**, **coder**, **reviewer**. Each one is cheaper because its context is narrower; the human reviewer (still required for prod) sees fewer rejected diffs because the cheap LLM reviewer catches the obvious ones first.

This page covers when to pick which profile, how the agents hand off, how to write a custom graph, the cost trade-offs, and how to debug a stuck loop.

## The three default agents

| Agent | Tools | Input | Output |
|---|---|---|---|
| **planner** | Read-only (file read, grep, listing) | Lifecycle context + repo snapshot | A markdown plan listing "Files to touch", "Files NOT to touch", "Validation" |
| **coder** | Full edit surface (read/write, shell, git ops) | `planMarkdown` + repo state + optional `reviewerFeedback` | A changeset diff |
| **reviewer** | Read-only | `planMarkdown` + the coder's diff | `VERDICT: approve` or `VERDICT: request_changes` with structured reasoning |

The planner's tool surface is **defensively** filtered to read-only at the runtime level. Even if a misconfigured lifecycle YAML binds a write skill to a planner-kind agent, the model never sees the tool. Same for the reviewer. See [Tools by agent kind](#tools-by-agent-kind).

The coder gets a smaller context than V1's monolithic agent — it doesn't carry the planner's transcript, just the plan markdown. That saves tokens on the most expensive step. Coder steps that touch files outside the plan's "Files to touch" emit an `AGENT_DECISION` event with `kind: out_of_scope_edit`; the reviewer reads those as a hint and tends to flip to `request_changes` even before its LLM call.

## Picking a graph profile

Set this per project: **Settings → Agent graph → fast / careful / custom**. Default is **careful** for new projects (#491) — a freshly-onboarded project has no backlog, so the parallel `fast` fan-out guarantees a broken first run. Projects that existed before the default flip keep whatever the operator chose; operators ready to trade quality for throughput can flip to `fast` from the Lifecycle page.

| Profile | When to pick | Trade-off |
|---|---|---|
| **fast** | Side projects, single-developer codebases, throwaway prototypes | Cheapest, simplest. One agent per node; no reviewer pass; you rely on the human gate for quality. |
| **careful** | Shared codebases, mandatory CI, production gate, anything you'd be embarrassed to revert | ~2–2.5× the cost of fast on average. Fewer human review cycles in exchange — the cheap reviewer catches the obvious mistakes before a human sees them. |
| **custom** | You need a step the defaults don't have (e.g. a separate test-writer between coder and reviewer) | Same as careful plus whatever you add. You own the YAML. |

The `careful` graph definition lives in `@mergecrew/domain/graph-profile.ts` as `CAREFUL_GRAPH`. It's wired identically to a custom YAML — operators who want to fork it can copy + paste it as a starting point.

## Reviewer loop

```mermaid
flowchart LR
    Start([__start__]) --> Plan[planner<br/>read-only tools]
    Plan -->|planMarkdown| Code[coder<br/>full edit surface]
    Code -->|diff| Draft[[VCS: open draft PR]]
    Draft --> Rev{reviewer<br/>read-only}
    Rev -- request_changes<br/>up to REVIEW_LOOP_CAP --> Code
    Rev -- approve --> Post[[VCS: postReview approve<br/>+ markReadyForReview]]
    Post --> End([__end__])

    classDef agent fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    classDef gate fill:#fef3c7,stroke:#d97706,color:#92400e
    classDef vcs fill:#ede9fe,stroke:#7c3aed,color:#4c1d95
    class Plan,Code agent
    class Rev gate
    class Draft,Post vcs
```

The draft-PR + reviewer-verdict surfacing is best-effort: a `postReview` failure (auth, draft-unsupported adapter) is logged and the run continues. See [`02-architecture/07-vcs-adapter.md`](../02-architecture/07-vcs-adapter.md#draft-pr--reviewer-verdict-surfacing) for the adapter contract.

The default loop cap is **3 rounds** (one initial coder pass plus up to 2 retries), tunable via `REVIEW_LOOP_CAP`. After exhaustion the run records `REVIEW_LOOP_EXHAUSTED` with the reviewer's last `reasoning` + `requestedChanges` in the event payload, then the workflow advances normally — the changeset surfaces on its existing path (Changesets list / inbox / Slack) with no further coder retries. The timeline event on the run-detail page is where to read what the LLM reviewer was unhappy about.

Each loop round runs the full coder agent, which is expensive. Watch the **Agents** card on the run-detail page: a coder with a `3×` badge tells you the reviewer was unhappy twice. If you see that pattern on many runs, the planner is probably under-specifying — tighten the prompt or use a richer planner model.

## Specialist reviewers (conditional agents)

A workflow can carry extra reviewers that only run where a mistake is expensive: a security reviewer on PRs that touch auth code, a source checker on PRs that add cited numbers to docs. Declare them as ordinary agents of kind `Reviewer`, give them a `runWhen`, and list them in the workflow after the reviewer:

```yaml
lifecycle:
  workflows:
    - id: multi-agent
      agents: [planner, coder, reviewer, security-reviewer, source-checker]
agents:
  security-reviewer:
    kind: Reviewer
    description: Checks authn/authz, session handling and secrets.
    skills: [repo.read_file, repo.list_paths, repo.search]
    runWhen:
      changedPaths: ["src/auth/**", "src/session*.ts", "src/billing/**"]
    budget: { usd: 1 }
  source-checker:
    kind: Reviewer
    runWhen:
      changedPaths: ["docs/specs/**", "data/*.csv"]
    budget: { usd: 1 }
```

**`runWhen.changedPaths`** is a list of repo-relative [picomatch](https://github.com/micromatch/picomatch) globs (`dot: true`, the same syntax as blast-radius and risk-score globs). The runner evaluates it right before the agent would start, against the run's branch diffed with the base branch (`git diff origin/<base>...<branch>`):

- **No changed path matches:** the step is recorded as skipped (status `done`, `output.skipped: true`, `output.skipReason`, an `AGENT_STEP_SKIPPED` timeline event). No sandbox, no model call, no cost. A skipped Reviewer carries `verdict: approve`, so the run continues as if it approved.
- **A path matches:** the agent runs like any reviewer.
- **The diff can't be read** (remote-agent executor, git error): the agent runs. Skipping a safety reviewer on an unknown diff is the expensive mistake.

`runWhen` works on any agent kind and in any profile; in a `fast` workflow the condition is evaluated when the parallel fan-out dispatches it, so it is most useful in a workflow that runs after the one that writes code (chained with `out`).

**How the review chain runs (careful / custom graphs).** The graph's reviewer node runs first. When it approves, the workflow's other `Reviewer`-kind agents (the ones not bound to a graph node) run one at a time in the order the workflow lists them, before the graph's `approve` edge is followed:

```mermaid
flowchart LR
    Code[coder] --> Rev{reviewer}
    Rev -- approve --> S1{security-reviewer<br/>runWhen}
    S1 -- approve / skipped --> S2{source-checker<br/>runWhen}
    S2 -- approve / skipped --> End([__end__ + PR ready])
    Rev -- request_changes --> Code
    S1 -- request_changes --> Code
    S2 -- request_changes --> Code
```

- A specialist that requests changes sends the work back to the coder exactly like the reviewer does: same `carefulReviewerFeedback` input for the coder, same `REVIEW_LOOP_CAP` (it counts coder passes, whoever rejected), same `REVIEW_LOOP_EXHAUSTED` event.
- After the coder reworks, the whole chain runs again on the new diff (reviewer first, then each specialist whose `runWhen` matches).
- The draft PR is flipped to ready only when every applicable reviewer approved the current diff (an approve step finished after the latest coder step). The reviewer that approves last flips it. Each verdict is posted on the PR under the agent's name.
- Each specialist has its own `budget` / `runBudget`: run spend is counted per agent, not per kind, so specialists don't eat into the reviewer's `runBudget`.

**Opening cited links from a reviewer.** Reviewers are a read-only kind, so `write_external` skills such as `web.fetch_url` are hidden from them. A source checker can opt in by binding it with a per-step cap: `- name: web.fetch_url` / `config: { maxUses: 12 }`. Without the cap it stays hidden. Capped calls are GET-only (a call with custom headers is refused), go through the egress allowlist and the outbound secret scan like any web skill, and once the cap is used up further calls are refused with a message telling the agent to carry on. `config.maxUses` works the same for any client-executed skill.

On the run page a specialist step is labelled `Reviewer · <agent name>`, and a skipped step shows a `skipped` pill with the reason.

**Validation.** Save-time validation (API, editor, repo sync) rejects a workflow that names an agent that is neither defined under `agents:` nor built in (`planner`, `coder`, `reviewer` and the default roster agents), and any glob that is empty, absolute, uses `..` or `\`, or has unbalanced `[]` / `{}` / `()`. Errors point at the exact path and line, e.g. `agents.source-checker.runWhen.changedPaths.1: invalid glob "/data/*.csv": globs are repo-relative; drop the leading "/"`.

## Budget profiles (per-task budgets)

Some tasks deserve a smaller budget than others: a research task that's going nowhere should stop early. Define profiles in the lifecycle and let a task pick one:

```yaml
budgetProfiles:
  default: {}                 # untagged tasks: agent budgets exactly as configured
  research:
    description: Web research tasks; stop early if they go nowhere.
    run: { usd: 4 }           # whole-run cap
    agents:
      planner: { usd: 1.5 }   # shorthand: per-step AND per-run cap for this agent
      coder: { usd: 3 }
      # explicit form, per dimension:
      # reviewer: { budget: { usd: 0.5 }, runBudget: { usd: 1 } }
```

**New projects start with a $10 cap per run.** The default lifecycle template (the one a new project's lifecycle is created from) defines:

```yaml
budgetProfiles:
  default:
    run: { usd: 10 }
```

so every run of an untagged task stops at $10. Lifecycles that already exist keep what they have: a stored lifecycle is never rewritten, and projects created from an org's own default template get that template as it is. To let some tasks spend more, raise `default.run.usd` or add a profile with a higher run cap and tag those tasks with it. A hard cap set in the Run now dialog can only lower a run's cap, never raise it.

**How a task picks a profile:** start the intent body with the profile name in square brackets, e.g. `[research] Compare the three queue libraries`. The tag rides in the body, so it works the same wherever intents come from (the web inbox, `POST /v1/orgs/:slug/projects/:projectSlug/intent-inbox` with `{ "body": "[research] …" }`, a script) with no new field to plumb through. The tag stays in the body the planner reads. Matching is case-insensitive. No tag, or a tag that names no profile, uses `default` when the lifecycle defines one; otherwise the run has no profile and behaves exactly as before. Profile names are lowercase letters, digits, `-` and `_`.

**When it is decided:** at the run's first step, from the intent the run picks up (the oldest queued intent). The runner records it on `daily_runs.metadata.budgetProfile` (`{ name, source: intent-tag | default, unknownTag?, intentId, run }`) and emits `BUDGET_PROFILE_APPLIED`; every later step of the run uses the same profile. The run page shows the profile, its run cap and where it came from in its header: `budget profile research (run cap $4.00, from the task's [research] tag)`, `budget profile default (run cap $10.00, lifecycle default)` or `… picked at Run now`. The Run now dialog's spend estimate names the source the same way (your cap, the budget profile picked in the dialog, the task's `[tag]` profile, or the lifecycle's default profile), and its profile list shows the default profile's run cap.

**Agent overrides** replace that agent's `budget` / `runBudget` for this run only, per dimension: a field the profile doesn't set keeps the agent's own value. Agents the profile doesn't name keep their budgets.

**Whole-run cap (`run: { usd, tokens }`).** Before each step the runner sums every model turn of the run. A step's budget is clamped to what is left of the run (the same `clampBudgetForRun` math as per-agent run budgets). When the cap is reached, before a step or in the middle of one:

- the step ends `budget_exhausted` with reason `run_budget_exhausted: budget cap reached, run spent $4.01 of $4.00 (budget profile "research")`;
- any PR the run opened gets a comment and is closed, and the run's changesets are marked `blocked` (`blockedReason.kind: run_budget_exhausted`) so nothing reopens them; the branch stays on the remote;
- the orchestrator marks the step, workflow run and run `failed` (`metadata.failureReason: run_budget_exhausted`), emits `RUN_FAILED`, and dispatches nothing else;
- the step's transcript is still written to the transcript store.

A step that runs out of its *own* budget (not the run cap) behaves as before: the step fails and the workflow advances.

The cap is checked against recorded model turns, so a run can go over by at most the model call(s) in flight when it gets there (two engineers working in parallel each get the run's remaining budget).

## Run now with options

The project page ("Run with options…") and the Tasks page ("Run now…") open a dialog for a controlled start. The same options are on `POST /v1/orgs/:slug/projects/:projectSlug/runs`; `GET …/runs/options` lists what the dialog offers (queued tasks, budget profiles with their run caps, whether plan-only is possible, limits, and why runs can't start, if they can't).

| Option | Body field | What it does |
|---|---|---|
| Tasks | `next: N` or `intentIds: [...]` | The N oldest queued tasks, or the picked ones. **One run per task, run one after another**, at most 5 per start. |
| Instruction | `instruction` | With tasks: extra text for these runs only. Every agent gets it as `runInstruction` next to its input; the task is not changed, so a later run on it doesn't inherit it. With no task to attach to (nothing picked and nothing queued), the instruction is queued as a new task and the run works on it. |
| Budget profile | `budgetProfile` | A lifecycle `budgetProfiles` entry for these runs, instead of the one the task's `[tag]` (or `default`) picks. Recorded with `source: run-option`. |
| Hard cap | `usdCap` | USD cap per run (up to $500). Combined with the profile's `run` cap, the lower one wins. Reaching it stops the run as above: `failed`, "budget cap reached". |
| Plan only | `planOnly: true` | The run stops once its Planner or PM finishes: no graph successor is dispatched and no later workflow starts. The run ends `done` and its task goes back to the queue, so the plan can be reviewed before paying for the build. Refused when the project's runs have no Planner or PM. |

An empty body (or `{ intentId }`) starts one run exactly as before.

**How N tasks map to runs.** A run claims one task (the Planner or PM claims it), so N tasks are N runs. The API pre-creates them all as `pending`, each with its task saved on it and `metadata.batch = { id, index, total }`, and queues only the first. When a run ends, whatever its outcome, the orchestrator queues the next pending run of the batch; never two at once. A run whose task was cancelled or taken while it waited is skipped (`cancelled`, `cancelReason: task_unavailable`, nothing spent). Cancelling a run of a batch cancels the runs still waiting; so does pausing runs, or the stuck-run watchdog failing one.

The options are stored on the run as `metadata.runOptions` (`{ instruction?, budgetProfile?, usdCap?, planOnly? }`) and shown in the run page header.

## Custom graphs

Pick `custom` on project settings, paste a YAML body. Validated on save.

### Schema

```yaml
version: 1
graph:
  nodes:
    <node-key>:
      agentRef: <name-in-lifecycle-yaml>
    ...
  edges:
    - from: <node-key-or-__start__>
      to: <node-key-or-__end__>
      when: <optional-condition>  # used with conditional dispatch
```

Hard constraints, all enforced by the validator (see `validateGraphDefinition` in `@mergecrew/domain`):

1. Every `from` and `to` must reference a defined node, or use the special `__end__` sentinel as the target.
2. Exactly one node must have no inbound edge — that's the entry point.
3. At least one edge must terminate at `__end__`.
4. Every `agentRef` must exist in the project's lifecycle YAML.
5. No pure cycles without an entry node.

Malformed YAML rejects on save with a clear error.

### Example: plan-then-code (skip the reviewer)

If you want planner's structure without the reviewer's cost:

```yaml
version: 1
graph:
  nodes:
    plan: { agentRef: planner }
    code: { agentRef: coder }
  edges:
    - from: plan
      to: code
    - from: code
      to: __end__
```

### Example: four-agent with a test-writer

If your project's habit is "code first, then tests" and you'd rather invert it:

```yaml
version: 1
graph:
  nodes:
    plan:    { agentRef: planner }
    tests:   { agentRef: test_writer }  # custom agent defined in lifecycle yaml
    code:    { agentRef: coder }
    review:  { agentRef: reviewer }
  edges:
    - from: plan
      to: tests
    - from: tests
      to: code
    - from: code
      to: review
    - from: review
      to: code
      when: requestChanges
    - from: review
      to: __end__
      when: approve
```

`test_writer` is an arbitrary agent kind you define in your project's `mergecrew.yaml` under `agents:`. Use the same kind name in the graph YAML's `agentRef`.

## Cost trade-offs

The fast profile runs one agent. The careful profile runs three. Token math in practice:

- **Planner**: small context (just the lifecycle prompt + repo snapshot). Usually 5-15% of total tokens.
- **Coder**: largest. The plan markdown is much smaller than the planner's full transcript would have been, so even one careful coder step is roughly the same cost as the fast profile's single agent.
- **Reviewer**: small context (plan + diff, no full repo). Usually 10-20% of total tokens unless it loops.

Empirically: careful runs cost **~2-2.5× fast** when the reviewer approves on the first round, **~3-4× fast** when the reviewer loops once, **~5× fast** in the worst-case three-round path.

You can soften the multiplier by routing the planner and reviewer to a cheaper model. Edit the LLM profile's `capabilityRouting` to map `planner` and `reviewer` kinds to a fast-tier model (Claude Haiku 5.5, Claude Sonnet 5.5, GPT-6 Luna) while keeping the coder on the smart-tier model. The cheap reviewer is still much better than no review — its job is catching the obvious mistakes, not subtle ones.

## When the reviewer keeps rejecting

The most common careful-profile pathology: reviewer rejects, coder retries, reviewer rejects again. Usually one of these:

| Symptom | Likely cause | Fix |
|---|---|---|
| Reviewer cites the same `requestedChanges` every round | Coder isn't reading the previous feedback | Check the run-detail timeline: each `REVIEW_CHANGES_REQUESTED` event payload should appear in the next coder step's input. If it's not threaded, that's a runner bug — file an issue. |
| Reviewer flips its mind round-over-round | Reviewer is too smart for its prompt — over-thinking style stuff | Tighten the reviewer's prompt, or set it to a cheaper model that won't second-guess itself. |
| Reviewer flags out-of-scope edits the coder didn't make | Plan's "Files to touch" was too narrow | Re-prompt the planner to include adjacent test files in scope; or expand the "Files to touch" rule to allow `_test.ts` siblings. |
| Reviewer requests changes the plan didn't ask for | Reviewer is acting like a second planner | Tighten its prompt to "decide approve/request_changes, do not propose new work." The default prompt in `REVIEWER_SYSTEM_PROMPT` does this; if you've customized it, check. |

## When the planner is missing files

Symptom: planner's plan lists files unrelated to the bug, or omits the obvious one.

| Likely cause | Fix |
|---|---|
| Planner's tool surface is too narrow — it can't see the file | Confirm the planner's `skills` binding in lifecycle YAML includes at least `repo.read_file` + `repo.list_paths` + `repo.search`. |
| Planner's intent prompt is too vague | The default Discovery → Planner handoff passes the lifecycle's free-form text. If the intent doesn't mention the bug specifically, the planner has to guess. |
| Repo is large enough that the planner can't fit it in context | Switch planner to a long-context model. Or pre-summarize via a Discovery step. |

## When the coder edits out of scope

Symptom: coder's diff touches files the plan said NOT to touch. The runtime emits `AGENT_DECISION` with `kind: out_of_scope_edit`. The reviewer should flip to `request_changes` automatically — if it doesn't, the reviewer is over-eager to approve.

Often the underlying cause is that the planner's plan was vague — e.g. it said "fix the /healthz route" but didn't list `src/routes/health.ts` explicitly under "Files to touch". Tighten the plan structure; the planner's system prompt is in [`packages/agent-runtime/src/loop.ts`](../../packages/agent-runtime/src/loop.ts) as `PLANNER_SYSTEM_PROMPT` if you want to customize.

## Per-agent eval fixtures

Three new fixture kinds land under `packages/eval-fixtures/fixtures/`:

- `planner-finds-the-bug` — planner reads a broken Express handler, must mention `src/routes/health.ts` in its plan.
- `coder-implements-the-plan` — coder receives a pre-baked plan and must produce the right diff while staying inside the listed files.
- `reviewer-flags-out-of-scope` — reviewer sees a diff that touches a file the plan forbade and must `request_changes`.

These fixtures catch regressions at the agent level rather than the loop level. If the planner starts hallucinating files but the coder happens to recover, an end-to-end fixture might still pass while the planner regression is invisible. The agent-isolation fixture catches it.

Read more in [`docs/03-infrastructure/15-evals.md`](15-evals.md).

## Per-kind run budgets

Each stock agent declares a per-step `budget` *and* a cumulative
`runBudget`. `runBudget` caps the kind's total spend across one
workflow run — so two reviewer-driven loop-backs can't drag the run
past its expected ceiling. Stock defaults:

| Kind | per-step (tokens / USD) | run cumulative (tokens / USD) |
|---|---|---|
| Planner | 50k / 0.5 | 50k / 0.5 (single pass) |
| Coder | 200k / 4.0 | 600k / 12.0 (≤ 3 passes) |
| Reviewer | 30k / 0.3 | 90k / 0.9 (≤ 3 passes) |

The runner subtracts the kind's prior `model_turns` spend from the
`runBudget` before constructing the step's `BudgetTracker`, so a step
born into an already-exhausted kind short-circuits to `budget_exhausted`
on the first turn. Operator-defined agents in `mergecrew.yaml` can
override either field — see `packages/domain/src/stock-agents.ts` for
the shape. Prior spend is counted per agent (the step's `agentRef`), so
two agents of the same kind (a reviewer and a specialist reviewer) each
have their own run budget. A [budget profile](#budget-profiles-per-task-budgets)
can override both fields for one run and add a whole-run cap.

## Tools by agent kind

An agent receives the skills its lifecycle entry lists under `skills:`, filtered by its kind. One table in [`packages/domain/src/agent-tool-policy.ts`](../../packages/domain/src/agent-tool-policy.ts) drives both the runtime filter and lifecycle validation, so they can't disagree.

| Kind | Receives |
|---|---|
| Planner, Reviewer, Discovery, PM | `read` skills only |
| QA | `read` skills, plus `build.run_install` |
| Observation, DesignReviewer, BugTriage | `read` skills, plus `tracker.create_issue` |
| Coder, BackendEngineer, FrontendEngineer, SRE, custom kinds | every skill they are bound to |
| DocWriter | every skill it is bound to, but file writes and commits are limited to docs: `docs/**`, `doc/**`, `**/docs/**`, `**/*.md`, `**/*.mdx`, `**/*.rst`, `**/*.adoc` |

The restricted kinds (the first three rows) also get the deploy probes `web.smoke_check`, `web.screenshot_url` and `web.lighthouse`, `web.fetch_url` when it is bound with `config.maxUses`, and `web.search` (a provider tool). Issues filed with `tracker.create_issue` always get the proposed label, are capped per run and are deduplicated (see [Issues as the backlog](38-issues-backlog.md)). No restricted kind gets `memory.store`: those agents read untrusted content, and memory is read back by later runs without review.

**Validation warns, it doesn't reject.** When a lifecycle binds a skill the agent's kind will never receive (or a skill name that doesn't exist), the YAML editor shows a warning on that line, the save response lists it under `warnings`, and the runner logs it when the step starts. The lifecycle still saves and runs; the flagged skill just never reaches the model.

## Loop limits

Two per-step limits stop a runaway agent before its budget does:

- `maxStepsPerRun`: model turns in one agent step (despite the name, it is per step).
- `maxToolCallsPerStep`: tool calls across those turns.

An agent that doesn't set them gets **16 turns and 40 tool calls**. The default lifecycle sets them explicitly:

| Agent | Turns | Tool calls |
|---|---|---|
| discovery | 8 | 16 |
| pm | 6 | 12 |
| backend_engineer, frontend_engineer | 30 | 80 |
| qa | 10 | 16 |
| sre | 20 | 30 (each `deploy.status` poll is a call) |
| observation | 6 | 8 |
| design_reviewer | 6 | 10 |
| bug_triage | 8 | 16 |
| doc_writer | 16 | 32 |

The careful-flow stock agents keep their own values (planner 8 / 12, coder 16 / 20, reviewer 4 / 8). Lifecycles are stored with their limits filled in, so a lifecycle saved earlier keeps the limits it was saved with (12 turns / 8 tool calls for agents that didn't set them) until its YAML is saved again. Spend is still capped by `budget`, `runBudget`, budget profiles and the org's caps.

## Tunable limits

| Env | Default | What it does |
|---|---|---|
| `REVIEW_LOOP_CAP` | `3` | Max coder passes per careful run before `REVIEW_LOOP_EXHAUSTED` fires and the changeset surfaces to humans without further coder retries. |

## Migration notes

Projects created before #491 kept the **`fast`** default they were assigned at creation time — the migration only flipped the column default for new rows, no UPDATE was issued. Existing operators see no behavior change without an explicit Settings → Agent graph action. Old fixture YAMLs (no `kind:` field) load as `kind: end-to-end`.

Flipping a project to **`careful`** in Settings → Agent graph wires planner → coder → reviewer automatically. The orchestrator falls back to `STOCK_AGENTS_BY_REF` for any of the three kinds the operator hasn't defined in their `mergecrew.yaml`; operator-defined agents with matching agentRefs win over the stock fallback. **`custom`** parses the YAML body, validates it against the project's lifecycle agentRefs at save time, and runs the same chain dispatch (entry node → successor nodes; reviewer verdict drives routing on conditional edges).

## Related

- [`02-architecture/...`](../02-architecture) — the original V1 agent loop, for historical context.
- [Evals](15-evals.md) — agent-isolation fixtures + dashboard.
- [Operator runbook](05-operator-runbook.md) — when a step is stuck mid-loop.
