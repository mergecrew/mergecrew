# ADR-0013: A review posted on GitHub drives the review loop

**Status:** Proposed — 2026-12-16. Tracking: #1108.

**Scope:** one run per project at a time, as today. Parallel runs ([ADR-0014](0014-parallel-runs-scheduler-and-groomer.md)) are deferred until this loop runs without failures.

## Context

**Today's review loop.** In the `careful` graph profile (`CAREFUL_GRAPH` in `packages/domain/src/graph-profile.ts`) a run chains Planner → Coder → Reviewer. The Reviewer's verdict routes the chain: `approve` ends it, anything else goes back to the Coder. The orchestrator does this routing between steps (`dispatchGraphNext` in `apps/orchestrator/src/orchestrator.ts`), from the project's graph profile and each step's stored output. LangGraph only runs inside a single agent step (`packages/agent-runtime/src/loop.ts`). The loop relies on:

- **The loop cap.** `REVIEW_LOOP_CAP` (an environment variable, default 3) counts Coder steps in the workflow run. At the cap, `REVIEW_LOOP_EXHAUSTED` fires and the changeset goes to a person.
- **Feedback.** The Coder's input carries `carefulReviewerFeedback` (`reasoning`, `requestedChanges`). It comes from the run's latest finished Reviewer-kind step whose `output.verdict` is `request_changes` (`apps/runner/src/step.ts`). It has no file or line.
- **Specialist reviewers.** The workflow's other Reviewer-kind agents review one by one after the graph's reviewer approves, under the same cap (`packages/domain/src/conditional-agents.ts`).
- **PR state.**
  - The PR opens as a draft when the lifecycle has a Reviewer.
  - An approving reviewer marks it ready only when every applicable reviewer has approved the current diff (`allApplicableReviewersApproved` in `apps/runner/src/run-gates.ts`).
  - It then emits `CHANGESET_REVIEW_POSTED` `{verdict, flippedToReady, headSha}`.
- **Auto-merge** (`apps/orchestrator/src/auto-merge.ts`, `packages/domain/src/auto-merge.ts`) only trusts that event. It needs approve plus flipped to ready, a head still at `headSha`, the run `done`, CI passing and risk under the threshold.
- **Branch-update runs** dispatch their reviewers through the same `dispatchAgentStep`.

**What we want.** A project should be able to use a review posted on GitHub by someone other than Mergecrew instead of the built-in Reviewer, or next to it. The first reviewer is Claude. The review is paid by that reviewer's account, not the project's API spend. Claude offers two routes:

- **`anthropics/claude-code-action`.** It takes an OAuth token from a personal Pro or Max plan (`claude setup-token`, saved as a repo secret). Usage counts against that person's plan, and it works on any repo. This is the target.
- **The managed Claude Code Review.** It is only on Team and Enterprise plans and is billed to the organization's usage credits. It posts comments, a summary and a neutral check run, and it never approves. The verdict sources below cover it too.

A workflow for the Action can already produce a verdict Mergecrew can read. It:

- reviews drafts and every push;
- names Mergecrew's App in `allowed_bots`;
- is `continue-on-error`, so a failed review never turns CI red;
- keeps one sticky comment whose summary has a `Reviewed <first 7 of the head SHA>` line and a `Verdict: no issues found` or `Verdict: N issue(s)` line.

**What's missing** (#1108):

- Review and comment webhooks parse as `unknown` (`packages/adapters-vcs/src/github.ts`). The orchestrator only acts on `issues` and on `pull_request` closed, and the App events documented in `docs/connect-repo.md` don't include review events.
- `GitHubTrustGate.isTrustedActor` (`packages/domain/src/github-trust.ts`) rejects every bot except Mergecrew's own.
- The VCS adapter can post reviews but can't read reviews, threads, comments or a named check run.
- Nothing turns a GitHub review into a verdict for a given head commit.
- A run has nowhere safe to wait:
  - The stuck-run watchdog (`apps/worker-cron/src/stuck-run-watchdog.ts`) fails a `running` run two hours after it started, whatever it is doing.
  - `paused_gate` needs an approval to resume.
  - Auto-merge needs the run to be `done`.

## Decision

We will model the external reviewer as a Reviewer-kind agent whose step is completed by GitHub instead of by a runner. After the verdict, everything follows the path a built-in Reviewer takes today.

### Overview

The careful graph is unchanged. Only the Reviewer step is completed differently:

```mermaid
flowchart LR
  P[Planner] --> C[Coder]
  C -->|pushes to the PR branch| W{{"Reviewer step, waiting_external"}}
  W -->|"request changes, with findings"| C
  W -->|approve on the current head| RDY["Mark ready, emit CHANGESET_REVIEW_POSTED"]
  RDY --> AM["Auto-merge pass: CI, risk, head SHA"]
  W -->|"changes at the round cap"| EX["REVIEW_LOOP_EXHAUSTED, held for the owner"]
  W -->|"timeout, onTimeout: hold"| HOLD["Draft PR held for the owner"]
  W -->|"timeout, onTimeout: built_in"| SR[Stock Reviewer]
  SR -->|approve| RDY
  SR -->|request changes| C
```

One round, from the Coder's push to the next step:

```mermaid
sequenceDiagram
  autonumber
  participant O as Orchestrator
  participant R as Runner (Coder)
  participant GH as GitHub PR
  participant CA as Claude Action (personal plan)
  participant WC as worker-cron
  O->>R: dispatch the Coder step
  R->>GH: push commits to the PR branch (draft PR)
  R-->>O: step completed
  O->>O: dispatch the Reviewer: no runner job, step waiting_external with a deadline
  GH->>CA: pull_request synchronize
  CA->>GH: inline comments and the sticky summary (Reviewed sha7, Verdict)
  GH-->>O: webhook, only a poke saying which PR
  WC-->>O: periodic pass for missed webhooks and the deadline
  O->>GH: read a fresh snapshot: reviews, threads, comments, checks on the head
  O->>O: verdict reader: allowlisted logins, current head only
  alt request changes
    O->>R: next Coder round on the same branch, with the findings
  else approve
    O->>GH: mark ready, emit CHANGESET_REVIEW_POSTED with headSha
    Note over O,GH: the auto-merge pass merges once CI and risk allow
  else no verdict yet
    O->>O: keep waiting until the deadline
  end
```

### 1. Configuration: an `external` block in `mergecrew.yaml`

```yaml
agents:
  reviewer:
    kind: Reviewer
    external:
      provider: github # the only value for now
      reviewers: ['claude[bot]'] # logins whose reviews count (required)
      verdict:
        from: comment # comment (default) | review | check_run
        # check: Claude Code Review   # required when from is check_run
      request: none # none (default): the repo's workflow reviews every push
      #              comment: post requestComment when the step starts waiting
      # requestComment: '@claude review'
      waitMinutes: 30 # per round, 5 to 240
      onTimeout: hold # hold (default) | built_in
```

Only a Reviewer may have this block; on any other agent it is a schema error. It is defined as `ExternalReviewDef` in `packages/domain/src/lifecycle.ts`. Because it lives in the lifecycle, it is versioned with the rest of the project's config, and a committed `mergecrew.yaml` can set it. There is no new database column.

The mode depends on where the block sits:

- **github.** Put `external` on `agents.reviewer`. The careful graph's reviewer node binds that ref, so the GitHub review replaces the built-in one.
- **both.** Keep the built-in `reviewer`, and add a second Reviewer to the workflow after it, for example `claude_review` with `external`. It runs as a specialist reviewer, so the PR is only marked ready once both have approved the same head.
- **built_in** (the default). No `external` anywhere, so the code path is today's.

### 2. The waiting step

When `dispatchAgentStep` sees `external`, it does not queue a runner job. Instead it:

- creates the step with status `waiting_external` and `input.external = {prNumber, headSha, deadline, requested}`;
- posts the request comment if one is configured;
- emits `EXTERNAL_REVIEW_REQUESTED`.

A waiting step makes no model call and holds no runner. It doesn't count as in flight for the org's concurrency cap, which counts `pending` and `running` steps.

### 3. Resolving

One idempotent function resolves a waiting step:

1. **Read a fresh snapshot of the PR from GitHub,** never the webhook payload. The snapshot has:
   - the head SHA, state and draft flag;
   - reviews;
   - inline review threads, with path, line, commit, resolved and outdated;
   - conversation comments, with their edit time, so a sticky comment's latest version is used;
   - the check runs on the head.
2. **A pure verdict reader** in `packages/domain` turns the snapshot and the config into `pending`, `approve` or `request_changes`.
   - It counts only allowlisted logins, and only items tied to the current head: a comment whose `Reviewed` line matches the head, a review submitted on the head (APPROVED or CHANGES_REQUESTED), or the named check run on the head.
   - Everything else is `pending`: no review, a review of an older commit, a skipped or failed job, or a summary it can't parse. Having no review never counts as approval.
   - Unresolved, non-outdated inline threads by an allowlisted login on the head become findings, written as `path:line: text`.
3. **On a verdict:**
   - Write the built-in Reviewer's output shape (`verdict`, `reasoning`, `requestedChanges`), plus `external: {reviewer, headSha, source, findings, url}`.
   - Emit `EXTERNAL_REVIEW_RECEIVED`.
   - On approve, run the same readiness check and `markReadyForReview`, then emit `CHANGESET_REVIEW_POSTED` with `headSha`.
   - Complete the step through the same path as an `onStepReply` `completed` reply, which calls `dispatchGraphNext`.

   Routing, specialist chaining, the loop cap and `REVIEW_LOOP_EXHAUSTED` are unchanged.

4. **If the head moved while the step was waiting** (someone pushed), it waits for a review of the new head.

Three things trigger the resolver:

- **Webhooks, as a poke.** It runs on `pull_request_review`, `pull_request_review_comment`, `issue_comment` on a PR, and `check_run` or `workflow_run` `completed`, when the PR is a Mergecrew changeset with a waiting step. The payload only says which PR to look at. Because resolving is idempotent and only acts while the step is still waiting, redelivered or out-of-order webhooks do no harm.
- **A periodic pass.** worker-cron checks waiting steps every couple of minutes. A missed webhook, or an App that isn't subscribed to the new events, only delays the loop.
- **The deadline.** Once it passes:
  - `hold` fails the step with `external_review_timeout`, emits `EXTERNAL_REVIEW_TIMED_OUT` and ends the chain. The PR stays a draft for the owner.
  - `built_in` dispatches the stock Reviewer in its place.

### 4. The run stays open while it waits

The run stays `running` through the whole loop. It then finishes `done` the normal way, `afterRunEnded` and batches behave as they do today, and auto-merge's `runDone` condition still holds.

The watchdog changes in two ways:

- Time a run spends with a step in `waiting_external` doesn't count toward the two hours.
- A run whose current step is still waiting before its deadline is skipped, because the deadline belongs to the resolver.

### 5. Rework rounds

A `request_changes` verdict takes the existing reviewer → coder edge in the same run. The Coder works on the same branch, and its push updates the same PR, which starts the next review. The Coder's feedback gains the findings, with file and line. A branch-update run whose reviewers include an external one waits the same way.

### 6. Trust

- Only logins in `reviewers` count, and only on PRs that are Mergecrew changesets.
- Everyone else's reviews and comments are ignored, Mergecrew's own included. When GitHub refuses an approval from the PR's author, Mergecrew posts a COMMENT review instead, and the resolver must not count it.
- The allowlist applies only to this resolver. `GitHubTrustGate` for issue intake is unchanged.
- Reviewer text reaches the Coder as quoted reviewer input, marked as data. It is never treated as instructions that override the project's rules or the Coder's guard rails.

### 7. Non-regression

- Projects without `external` take exactly today's path. The new branch in `dispatchAgentStep` is the only way in.
- Before the orchestrator change lands, a golden integration test records today's careful flow. It covers the built-in reviewer, specialist reviewers, a loop-back, a branch update, and the auto-merge candidate the run produces. Every PR in the epic must keep it green.
- Roster projects are out of scope, because the roster graph has no Reviewer kind.

## Consequences

**Good.**

- The review is paid by the reviewer's account. The project's API spend drops by what its Reviewer steps cost, and the reviewer's plan limits apply instead.
- It is config only. One block in `mergecrew.yaml` turns it on for a project, and removing the block turns it off.
- The loop cap, the feedback, the ready flip, the specialist chain, branch updates and the auto-merge rules are reused, not copied, so there is one review path to test.
- A missed webhook costs a few minutes, not a stuck PR.

**Bad.**

- With one run per project, the project's queue waits while a review round runs: a few minutes per round with the Action, and at most `waitMinutes`. That is like a slow Reviewer step, but it isn't free. We accept that for now. Parallel runs, where a waiting run holds one slot and the others keep working, are planned in [ADR-0014](0014-parallel-runs-scheduler-and-groomer.md), deferred until this loop is solid.
- The repo's owner has to set things up outside Mergecrew:
  - install the Claude GitHub App;
  - save `CLAUDE_CODE_OAUTH_TOKEN` as a secret;
  - add the workflow;
  - subscribe Mergecrew's App to the review, comment and check events.
- The GitHub Action has limits:
  - Fork PRs get no secrets.
  - The Action skips a PR that edits its own workflow file, so that PR times out unless the owner reviews it.
  - Hitting a plan rate limit shows up as a timeout.
  - Marking the PR ready fires `ready_for_review`. In this mode the example workflow should leave that trigger out, or it reviews the same head twice.
- The verdict depends on the reviewer keeping a fixed summary shape. A review that doesn't parse stays `pending` and ends in a timeout, never a merge.
- `waiting_external` is a new step status. Everything that lists step statuses (run page, live view, run story) has to learn it.

## Alternatives considered

- **End the run once the PR is pushed, park the changeset, and start a rework run for each verdict,** like branch-update runs, so the queue keeps moving during reviews. Rejected for now:
  - The loop cap and the Coder's feedback are scoped to one run and would have to work across runs.
  - The run story would split into pieces.
  - It changes `afterRunEnded` and the batch paths today's flow depends on.
  - Several PRs open at once against the same base mean more conflicts and more branch updates.

  It can still come later on top of this design, because the verdict reader and the resolver don't depend on where the wait happens.

- **A `reviewSource` project setting** (built_in / github / both) as a database column with its own UI. Rejected: the lifecycle already decides which agents review, and a committed `mergecrew.yaml` replaces the stored lifecycle at the start of every run, so a second switch could disagree with it. A settings toggle that edits the YAML can come later.
- **LangGraph interrupts** (`interrupt()` with a checkpointer, resumed by the webhook). Rejected: run-to-step routing doesn't run in LangGraph, and a step's graph lives inside a runner process that would have to stay up while it waits. The database-backed step is the checkpoint we already have.
- **Trusting only GitHub's review state** (APPROVED or CHANGES_REQUESTED). Rejected as the only source: neither Claude's Action nor the managed review approves, so nothing would ever merge. It stays as one of the three verdict sources.
- **Reading the verdict from the webhook payload.** Rejected: payloads can be replayed, stale or out of order. Reading fresh from the API is what issue intake already does.

## Plan

These are the stories under #1108, re-scoped to this design:

| Issue | Story                                                                                                                                                     |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| new   | Golden test of today's careful flow: built-in and specialist reviewers, a loop-back, a branch update, the auto-merge candidate                            |
| #1177 | The `external` block in the lifecycle schema, its validation and docs (lifecycle YAML, not a project column)                                              |
| #1176 | VCS adapter: read reviews, review threads, conversation comments and check runs into a snapshot. GitLab and Gitea report it as unsupported                |
| #1174 | Parse review, review-comment and issue-comment events. Route review, comment and check events for Mergecrew changesets as a poke. Document the App events |
| #1175 | Allowlist used only by the resolver. Ignore Mergecrew's own reviews and anyone else's. The Coder gets reviewer text as quoted input                       |
| #1178 | Pure verdict reader, with table tests: stale SHA, skipped job, empty or malformed summary, untrusted login                                                |
| #1179 | The `waiting_external` step, the resolver, the periodic pass, the deadline and `onTimeout`, the watchdog change                                           |
| #1180 | Findings with file and line in the Coder's feedback. Rounds on the same branch. Branch-update runs with an external reviewer                              |
| #1181 | Auto-merge tests: an external approve on the current head merges, and one on an older head doesn't. The merge decision is unchanged                       |
| #1182 | Timeline events, run and changeset story, a live-view node for the external reviewer, the new step status                                                 |
| #1183 | A guide and an example workflow: the Claude Action on a personal plan, with the managed review as a second route                                          |
| #1184 | Orchestrator integration test with a fake VCS: changes → Coder → approve → done; a stale head; an untrusted login; a missed webhook; a timeout            |
| #1115 | Later: record plan-billed review runs per PR, so a review moved off the API bill doesn't look free                                                        |

First, a small contract change lands with the shared types, the config block and the event names (`EXTERNAL_REVIEW_REQUESTED`, `_RECEIVED`, `_TIMED_OUT`). That way stories running in parallel don't touch the same files. Within each wave below, stories can run in parallel:

1. **Additive, no behaviour change:** the config (#1177), VCS reads and webhook parsing (#1176, the parsing half of #1174), the verdict reader with the allowlist filter (#1178, #1175), and the golden test.
2. **Orchestrator:** waiting, resolving, the periodic pass, timeouts and the watchdog (#1179), with rework rounds and branch updates (#1180) and the auto-merge tests (#1181). The timeline and story work (#1182) and the docs (#1183) run alongside.
3. **E2E** (#1184), then turning it on for one project.

## Open questions

- Should the round cap be a per-project setting, or a per-external-reviewer one, instead of the `REVIEW_LOOP_CAP` environment variable?
- Is `request: comment` worth having in v1, or is "the workflow reviews every push" enough?
- Is 30 the right default for `waitMinutes`?
- Does v1 need `both` mode, or only `github`?
