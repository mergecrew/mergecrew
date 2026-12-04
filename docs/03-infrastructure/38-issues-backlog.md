# GitHub issues as the backlog

A project with a **GitHub Issues** tracker on its connected repo can use
the repo's issues as its backlog: a trusted issue becomes a queued task
on the project's **Tasks** page. Nothing here spends LLM money on its
own: queuing a task never starts a run.

## What queues a task

An open issue is queued when either:

- a **maintainer adds the approval label** (default `mergecrew:ready`).
  This always works; or
- a **maintainer opens it** and the project turned on **Auto-queue
  issues opened by maintainers** (off by default).

"Maintainer" means someone with `admin`, `maintain` or `write` access to
the repo, the same rule as [trusted-only intake](20-github-app-setup.md#trusted-only-intake-issues-and-pull-requests).
A label added by anyone else doesn't count.

Issues the **mergecrew App opens itself** (agents filing follow-ups)
are never queued on their own, even with auto-queue on. They carry the
**proposed label** (default `mergecrew:proposed`) and wait until a
maintainer adds the approval label. The App adding the approval label
doesn't count either. Agents can't feed themselves work.

| Issue | Auto-queue off (default) | Auto-queue on |
|---|---|---|
| Opened by a maintainer | not queued | queued |
| Opened by the mergecrew App | not queued | not queued |
| Opened by anyone else | not queued | not queued |
| Approval label added by a maintainer | queued | queued |
| Approval label added by anyone else | not queued | not queued |
| Closed | not queued | not queued |
| Assigned to anyone | not queued | not queued |
| Carries the in-progress label from another run or project | not queued | not queued |

An issue that is **assigned** or carries the **in-progress label**
(default `mergecrew:in-progress`) is already taken, so it is never
queued, whatever its other labels. The in-progress label only counts
as taken when someone else put it there: the label one of this
project's own runs added doesn't block that project.

### Dependencies

An approved issue **waits while an issue it depends on is open**. Its
dependencies are the `#12` references and same-repo issue links on any
line of its body that contains "Depends on" (any case, so
`**Depends on:** #12, #14` works). References to other repos are
ignored. Once every dependency is closed, the issue is queued; if one is
reopened while the task is still queued, the task is cancelled
(`issue_waiting`) and comes back when it closes again.

So a maintainer can approve a whole planned sequence at once: each
issue is queued as the ones before it are closed (usually when a PR
that closes them merges), and nobody has to move labels by hand. A
task a run already picked up isn't affected.

## The task

- Its text is the issue's title (first line) and body, with HTML
  comments from issue templates dropped, plus a line naming the issue.
- Its source is `github:issue:<owner>/<repo>#<number>`. The issue's
  number and link are shown on the Tasks page.
- There is at most one queued task per issue.
- **Budget profile from a label.** When one of the issue's labels names
  a budget profile of the project's lifecycle (`budgetProfiles:`), the
  title starts with that profile's tag, e.g. `[research] Find the roof
points`, so the run uses that profile. The first profile in the
  lifecycle's order wins when several match; `default` is never picked
  by a label. Adding or removing the label refreshes a still-queued task.

## Keeping the task in step with the issue

| On the issue                                                                                                          | Effect on its task                                                                       |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Edited                                                                                                                | A still-queued task gets the new title and body; a changed "Depends on" line is applied. |
| An issue it depends on is closed                                                                                      | Queued, once all its dependencies are closed.                                            |
| An issue it depends on is reopened                                                                                    | A still-queued task is cancelled until that issue closes again.                          |
| Closed, deleted or transferred                                                                                        | A still-queued task is cancelled.                                                        |
| Approval label removed (and nothing else qualifies it)                                                                | A still-queued task is cancelled.                                                        |
| Assigned, or the in-progress label added by another run or project                                                    | A still-queued task is cancelled.                                                        |
| Reopened, label added again, unassigned, or the other in-progress label removed, after the sync cancelled it          | Queued again.                                                                            |
| Approval label added again by a maintainer after a run took the task, or after someone cancelled it on the Tasks page | Queued again (not while a run is still working on it, and not while the issue is taken). |

A task a run already picked up is never changed or cancelled by the
issue. A task cancelled on the Tasks page stays cancelled until a
maintainer re-applies the approval label. Re-applying the approval
label while the issue is assigned or labelled in progress by someone
else does nothing: re-apply it once they let the issue go.

## Runs

Queuing only adds work to the list. **Runs still start only from
Run now or an enabled schedule**, and the run's Planner / PM claims
the next queued task. While runs are paused (org or project), issues
still queue, but nothing starts.

### Run order

Without a priority order, the next task is the oldest queued one.

The **priority order** setting is a list of milestone titles or label
names, most important first. A run then takes:

1. tasks from issues whose milestone or a label matches an entry, in the
   list's order, and within one entry the lowest issue number first;
2. then everything else (issues matching no entry, and tasks typed on
   the Tasks page), oldest first.

For example, with `Mobile web`, `Phone performance`, `bug`, every queued
Mobile web issue runs before any Phone performance one, and an issue
with no milestone but the `bug` label comes after both. Combined with
"Depends on", a maintainer can approve a whole roadmap at once: each
ticket waits for its dependencies, and once ready, takes its place in
the order.

Each task stores its place (`queue_rank`). It is set when the task is
queued, updated when the issue's milestone or labels change, and the
reconcile pass re-ranks queued tasks after the priority order itself
changes (within 15 minutes). Run now's task list and "run the next N"
use the same order.

## Runs and the issue

- **Closing the issue on merge.** The pull request a run opens says
  `Closes #n`, but GitHub doesn't act on that for every merge: not for a
  merge made by a GitHub Actions workflow's token, for example. So the
  reconcile pass also checks the issues this project's runs worked on in
  the last 30 days: if one is still open and the pull request its run
  opened has merged, mergecrew closes it as completed, with a comment
  naming the pull request. The issues that depend on it are released in
  the same pass. At most 10 pull requests are checked per pass; nothing
  is closed for a pull request that is open or was closed unmerged.
- **Claim re-check.** When a run's Planner / PM claims an issue-backed
  task, mergecrew re-reads the issue before touching it. If it was
  closed (or deleted) in the meantime, or someone else took it (it has
  an assignee, or another run or project put the in-progress label on
  it), the run is cancelled right away and the issue is left as it is:
  no label, no comment. The run page and the Tasks page say why, and
  the task is cancelled with a reason the issue sync owns, so it is
  queued again by itself once the issue is reopened or let go. The
  next run of a "Run now" batch still starts.
- **In-progress label.** Otherwise mergecrew adds the in-progress label
  (default `mergecrew:in-progress`) so people, other agents and other
  mergecrew projects on the repo can see the issue is taken. If the
  repo doesn't have the label yet it is created. The label comes off
  when the run fails, is cancelled, or finishes without opening a pull
  request (a plan-only run, for example). When the run finishes with a
  pull request, the label stays: the PR says `Closes #<n>`, so the issue
  is still in flight until the PR merges and closes it. If the PR is
  closed without merging, remove the label by hand to release the issue.
- **Comment on pickup.** When a run's Planner / PM claims an
  issue-backed task, mergecrew comments on the issue once with a link to
  the run page (when `WEB_BASE_URL` is set) and one line saying it is
  being worked on.
- **Outcome.** If that run fails or is cancelled, the same comment is
  edited to say so, with a hint to re-apply the label to queue it again.
  A run that finishes normally leaves the comment as is. There is at
  most one comment per run per issue. The comment's id and what it last
  said are stored on the task, so replayed events change nothing. A
  deleted comment is replaced by a new one.
- **Pull request.** The run's PR body ends with `Closes #<n>` for each
  issue (on the same repo) its tasks came from, so merging the PR closes
  the issue. This applies to the PRs the runner opens and to
  `repo.git.open_pr`.
- **Links.** The issue is linked on the Tasks page, the runs list, the
  run page and the Live page (active runs, recent runs and "Up next").

Comments are product-level only: no failure details, logs or hosts.
Labels and comments are driven by `TASK_CLAIMED`, `RUN_COMPLETED`,
`RUN_FAILED` and `RUN_CANCELLED` timeline events and serialized on the
orchestrator's `github.issues` queue. What each run did with the label
is stored on the task next to the comment state, so replayed events
change nothing: a replay never re-checks an issue the run already
labelled, and never removes a label the run didn't add.

## Working alongside other tools and agents

mergecrew is one of possibly several things picking up issues on a
repo: people, other AI agents, or another mergecrew project on the same
repo. To make sure two of them never work the same ticket:

- **Skip issues that are assigned or labelled `mergecrew:in-progress`.**
  Either one means someone already took the issue.
- **Assign yourself when you take one.** mergecrew treats any assignee
  as a claim: it won't queue the issue, cancels a task still waiting
  for a run, and stops a run that finds the issue assigned when it
  claims it. Unassign when you let it go, and mergecrew queues it again
  if it still qualifies.
- mergecrew can't be assigned (GitHub Apps can't be issue assignees),
  so it marks its own claims with the in-progress label instead. Tools
  that can't assign may add that label to claim an issue the same way.
- Projects sharing a repo should keep the same in-progress label (the
  default does), so each sees the others' claims.

The check happens when the issue is queued, when it changes, on every
reconcile pass, and once more when a run claims it, so a claim made
anywhere in between is respected. It is not a lock: two claims made
within moments of each other can still both go through.

## Agents file issues instead of editing backlog files

Parallel runs that edit the same BACKLOG / TODO file conflict, so
follow-ups go to the tracker instead:

- The default lifecycle and the stock prompts of the agents that write
  (Coder, Backend / Frontend Engineer, Doc Writer) say: file follow-ups,
  discoveries and deferred work with `tracker.create_issue`, never in
  BACKLOG / TODO / ROADMAP files. Docs keep the mission, specs and
  decisions only. The default lifecycle binds `tracker.create_issue` to
  those agents. Read-only kinds (Discovery, PM, QA, …) mention follow-ups
  in their output instead.
- `tracker.create_issue` tells the model to keep issues concise and
  product-level, with no secrets, credentials, infrastructure details or
  internal URLs, because the repo may be public. Titles are capped at
  120 characters and bodies at 4000.
- Every issue an agent files gets the **proposed label**. The approval
  label is stripped if an agent asks for it. Agent-filed issues are
  never queued until a maintainer approves them.
- **Rate limit:** a run files at most `maxIssuesPerRun` issues (default
  5) across all its steps. Further calls are refused with a message
  telling the agent to list the follow-ups in its output.
- **Dedupe:** before filing, the open issues' titles are fetched (one
  call). If one is similar enough (word-overlap ≥ 0.8), the issue isn't
  filed and the agent is told the existing issue's number only. Open
  issues can come from anyone, so their titles are never shown to the
  agent. Refused filings don't count against the cap.
- **Reviewer note:** with a tracker configured, a PR whose changes touch
  files named like backlog / todo / roadmap / follow-ups (docs, not
  source files) gets a "Reviewer note" in its body listing them. The
  edit isn't blocked.

## How it is delivered

- **Webhook.** The GitHub App's `issues` events (opened, edited, closed,
  reopened, labeled, unlabeled, assigned, unassigned, deleted,
  transferred, milestoned, demilestoned) are handled by the orchestrator. Label events for labels
  other than the approval and in-progress labels and the lifecycle's
  budget profile names are ignored. Closing, reopening or deleting an
  issue also re-checks the approved issues that depend on it. An event
  that can't change anything (no approval label, auto-queue off, no
  queued task for the issue) makes no GitHub call. Otherwise the issue
  is re-read from GitHub before acting on it, since webhooks can arrive
  out of order. Handling is idempotent: a redelivered event changes
  nothing.
- **Reconcile pass.** worker-cron enqueues one job per project with a
  GitHub Issues tracker every 15 minutes
  (`WORKER_CRON_ISSUE_RECONCILE_MIN`). Each job makes a single GitHub
  list call for issues updated since the previous pass (24 hours back
  the first time) and applies the same rules, catching missed
  webhooks. It then lists the open issues (up to 10 pages) and
  re-checks, oldest first and at most 25 per pass, approved issues that
  didn't change themselves: ones whose dependencies closed, queued
  ones waiting on a reopened dependency, and approved ones that never
  got a task (for example, labelled before the approval label was set
  to that name). No LLM calls.

Both paths use an installation token scoped to the connected repo with
`issues: write` and `metadata: read`, minted through the org ↔
installation binding check. Trust checks fail closed: if GitHub can't
confirm who someone is, the issue isn't queued.

## Settings

Project settings → **Issue tracker** (GitHub Issues):

| Setting                                             | Config key                  | Default                              |
| --------------------------------------------------- | --------------------------- | ------------------------------------ |
| Approval label                                      | `approvalLabel`             | `mergecrew:ready`                    |
| Auto-queue issues opened by maintainers             | `autoQueueMaintainerIssues` | off                                  |
| Proposed label                                      | `proposedLabel`             | `mergecrew:proposed`                 |
| In-progress label                                   | `inProgressLabel`           | `mergecrew:in-progress`              |
| Most issues an agent run may file                   | `maxIssuesPerRun`           | 5 (0 turns filing off, max 50)       |
| Priority order (milestones or labels, one per line) | `priorityOrder`             | empty: oldest first (max 50 entries) |

The proposed label must differ from the approval label, and the
in-progress label must differ from both.

## Setup

1. The GitHub App must be subscribed to **Issues** events (see
   [GitHub App setup](20-github-app-setup.md)). Without it only the
   reconcile pass queues issues, up to 15 minutes late.
2. Connect the repo and keep the GitHub Issues tracker that onboarding
   creates (or pick it under Project settings → Issue tracker).
3. Create the approval and proposed labels in the repo if you want them
   to show up in GitHub's label picker. The in-progress label is created
   the first time a run claims an issue, if the repo doesn't have it.
