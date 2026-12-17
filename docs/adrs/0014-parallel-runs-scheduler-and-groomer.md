# ADR-0014: Parallel runs per project, a conflict-aware scheduler and a backlog groomer

**Status:** Deferred — 2026-12-16. Tracking: #1088.

> **Deferred until the GitHub review loop ([ADR-0013](0013-external-review-on-github.md)) is solid.** That loop is built and proven first, with one run per project at a time, until it runs without failures. Nothing in this ADR is built before then. When it is, this plan is reviewed again against what that work taught us, and only then moves to Proposed.

## Context

A project runs one ticket at a time:

- **The guards.** `handleRunDue` (`apps/orchestrator/src/orchestrator.ts`) skips when the project has a run that is pending, running or paused. worker-cron skips too (`apps/worker-cron/src/main.ts`). A "Run now" batch starts its runs one after another (`startNextInBatch`).
- **The pick.** The run takes the oldest queued task when its Planner starts (`takeRunTask` in `apps/runner/src/intent-claim.ts`).
- **The order** comes from issue intake (`packages/domain/src/github-issue-intake.ts`). It follows `priorityOrder` by milestone or label, then issue number. An issue waits while an issue it "Depends on" is open, and an issue someone already took is never queued.
- **Nothing in the way of parallel runs.** Workspaces and branches are per run (`mergecrew/<runId>`), and branch-update runs already merge a moved base into open pull requests.

[ADR-0013](0013-external-review-on-github.md) adds a review step that waits on GitHub for minutes per round. With one run at a time, the whole queue waits with it. With several runs in parallel it doesn't matter, as long as runs that would touch the same code aren't started side by side, because those end in merge conflicts and wasted rounds.

Nothing today knows what a ticket is likely to touch. The queue only knows its order and its declared dependencies.

Issue #1088 proposed lanes by milestone, path locks taken at plan time, project-wide locks for hot-spot files, a merge queue and an overlap report from history. This ADR keeps those ideas and adds a groomer, so a ticket has a footprint before its run starts, not only after its plan.

## Decision

Projects can run several tickets in parallel, up to a cap. A scheduler picks which queued ticket starts next so that tickets running together don't overlap. A backlog groomer keeps every queued ticket's expected footprint, and flags overlaps and duplicates, so the scheduler has something to go on.

```mermaid
flowchart LR
  I[Approved issues] --> Q[Ordered queue: priority, Depends on]
  G[Backlog groomer] -->|footprints, overlaps, duplicates| Q
  Q --> S{Scheduler: free slot?}
  S -->|next ticket that overlaps nothing in flight| R1[Run 1]
  S --> R2[Run 2]
  S -.->|overlaps a run in flight: waits| Q
  R1 -->|plan and branch refine its footprint| S
  R2 -->|"waiting for a GitHub review still holds a slot"| S
```

### 1. Slots

- A new project setting, `maxParallelRuns`, defaults to 1, which keeps exactly today's behaviour.
- A run holds a slot from the moment it is created until it ends. That includes the time it waits for a review on GitHub. Paused runs also hold their slot.
- The two in-flight guards become a slot count, and the org's concurrency cap and spend limit still apply on top.
- When a run ends, the scheduler fills the free slot, the way `startNextInBatch` does for a batch today. A worker-cron tick starts up to the free slot count.

### 2. Footprints

A task's footprint is the set of repo paths or globs, and the areas, it is expected to change. It has three sources, and a later source refines an earlier one:

1. **Declared,** when the task is queued:
   - the task's `contextPaths`;
   - `area:*` labels mapped to globs in the project's config;
   - a `Touches:` line in the issue body.
2. **Groomed:** the groomer's estimate, with a confidence (section 5).
3. **Observed,** once the run is going:
   - the paths named in the Planner's plan;
   - the files actually changed on the run's branch, until the pull request merges or closes.

**Hot spots** are shared files that conflict whatever the change: the package manifest and lockfile, shared types, global styles, the router and navigation, data catalogs. The project configures the list. A footprint that includes a hot spot overlaps every other footprint that includes one, even when the paths differ.

The footprint is stored on the task as `{ paths, areas, source, confidence, updatedAt }`. A pure function in `packages/domain` decides whether two footprints overlap, using the existing glob helpers (`path-glob.ts`).

### 3. The pick

When a slot is free, the scheduler walks the queue in its existing order. It skips:

- tasks that are blocked by "Depends on";
- tasks whose footprint overlaps any footprint in flight. "In flight" means the running and waiting runs, plus the open Mergecrew pull requests that haven't merged yet.

It then starts a run with that task assigned. The run doesn't claim "the oldest queued", and the claim is atomic, so two slots never take the same task.

- **An empty or low-confidence footprint** counts as overlapping everything, so the task runs alone. A project can relax this.
- **Each decision is recorded.** A skipped task gets `TASK_DEFERRED_OVERLAP { taskId, blockedBy, paths }`, so the queue page can say, for example, "waits for #12: both touch `src/views/**`".
- **Merge conflicts can still happen,** because footprints are estimates. Branch-update runs stay the safety net.
- **Files outside the footprint.** At review, a changed file that another run's footprint holds is flagged.

### 4. The merge queue

Auto-merge already merges one pull request per pass. With several open at once, before it merges the next one it updates that branch from the base and waits for CI to pass again. If the update conflicts, a small branch-update run (Coder only) fixes it. If that fails too, the pull request is closed and the task goes back to the queue, to be redone on the new base.

### 5. The backlog groomer

An agent runs on the project's queued and approved tickets. It runs when the queue changes (debounced) and on a schedule, with its own small run budget. It is a planning-kind job, so it uses the planning model.

**What it reads:**

- the issue text;
- the repo tree;
- the recent merged pull requests and their files.

**What it writes, to Mergecrew only, by default:**

- **A footprint per ticket,** with a confidence.
- **Overlaps between queued tickets,** as suggested "Depends on" links or a suggested order.
- **Likely duplicates,** and tickets that are too vague or too big to run as one ticket. These are flagged for the owner.

**Limits:**

- **It never approves, closes or edits tickets on its own.** Posting its suggestions back to GitHub, as comments or labels, is a project setting and off by default.
- **The owner accepts or dismisses each suggestion.** Accepted "Depends on" links are written to the issue, so intake keeps its single source of truth.

### 6. With GitHub review (ADR-0013)

With `maxParallelRuns` of 2 or more, a run waiting for an external review holds one slot while the others keep working. A project in `github` review mode should use 2 or more. The docs should say so.

## Consequences

**Good.**

- Waiting for a review, a slow CI or a rate-limit pause stops blocking the project.
- Fewer conflicts than blind parallelism. Overlapping tickets wait for each other, and the reasons are visible.
- With the default of 1, today's flow is unchanged.

**Bad.**

- **More moving parts:** a scheduler, footprints and a groomer agent with its own spend.
- **Footprints are guesses.** A wrong one costs a conflict, and the branch-update runs pick it up, or a needless wait.
- **Several open PRs at once mean more branch updates,** and the auto-merge pass still merges one per pass.
- **Dev deploys race.** One dev environment receives several PRs' deploys. They need to be serialized per project, or run as previews per PR. To decide before turning this on.
- **Spend rises faster,** with more runs at once. The org spend limit and the run budgets still cap it.

## Alternatives considered

- **Raise the cap and let branch updates fix conflicts.** Rejected. Overlapping tickets rewrite the same code, branch updates turn into real rework, and the reviewers review the same files twice.
- **Ask the owner for every footprint.** Rejected as the only source. The groomer fills it in and the owner corrects it, and declared footprints still win.
- **Lock by area or by milestone (one run per lane, as #1088 proposed).** Kept as the simple form of overlap. `area:*` labels map to globs, and a task with no footprint falls back to its milestone as its lane, so a project can run in parallel safely without the groomer.

## Plan

| Story | What                                                                                                                                      |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Overlap report, read-only: file overlap between milestones and areas from merged PRs and plans, to choose safe settings first             |
| 2     | `maxParallelRuns` (default 1): slots replace the in-flight guards. Fill a slot when a run ends. Golden test that 1 is unchanged           |
| 3     | Task footprint: storage, declared sources (`contextPaths`, `area:*` globs, `Touches:`), hot spots, the pure overlap function, table tests |
| 4     | The conflict-aware pick: a task assigned at run start, an atomic claim, `TASK_DEFERRED_OVERLAP`, open PRs counted as in flight            |
| 5     | Observed footprints: from the plan, and from the branch's changed files until merge; flag changed files another run holds                 |
| 6     | The merge queue: update the next branch from the base and wait for CI before merging it; a branch-update run on conflict                  |
| 7     | The backlog groomer agent: input, output schema, triggers, budget, suggestions stored in Mergecrew                                        |
| 8     | Queue page: slots, footprints, why a task waits, accept or dismiss groomer suggestions; optional write-back to GitHub                     |
| 9     | Dev deploys with parallel runs: serialize per project, or preview environments per PR                                                     |
| 10    | Integration test: two non-overlapping tickets in parallel, an overlapping third waits, a waiting review doesn't block                     |
| 11    | Docs: parallel runs, footprints, the groomer, and the recommended settings with GitHub review                                             |

Story 1 goes first and changes nothing. Then stories 2, 3 and 7 can start in parallel. Stories 4 and 5 need 2 and 3, and story 6 needs 2. Story 8 needs 4 and 7. Story 9 must be settled before a project turns on more than one slot.

**Measure,** with one slot and then with two: pull requests merged per hour, cost per merged pull request, conflicts per merged pull request, and branch-update runs.

Issue #1088 becomes the tracking issue for these stories.

## Open questions

- What default cap should a project in `github` review mode suggest: 2 or 3?
- Should the groomer write its suggestions to GitHub by default on private repos?
- Is a low-confidence footprint "run alone", or "overlap only on the same area"?
- Dev deploys: serialize them, or per-PR previews? This depends on the deploy adapters.
