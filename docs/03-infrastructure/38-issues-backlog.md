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

## The task

- Its text is the issue's title (first line) and body, with HTML
  comments from issue templates dropped, plus a line naming the issue.
- Its source is `github:issue:<owner>/<repo>#<number>`. The issue's
  number and link are shown on the Tasks page.
- There is at most one queued task per issue.

## Keeping the task in step with the issue

| On the issue | Effect on its task |
|---|---|
| Edited | A still-queued task gets the new title and body. |
| Closed, deleted or transferred | A still-queued task is cancelled. |
| Approval label removed (and nothing else qualifies it) | A still-queued task is cancelled. |
| Reopened, or label added again, after the sync cancelled it | Queued again. |
| Approval label added again by a maintainer after a run took the task, or after someone cancelled it on the Tasks page | Queued again (not while a run is still working on it). |

A task a run already picked up is never changed or cancelled by the
issue. A task cancelled on the Tasks page stays cancelled until a
maintainer re-applies the approval label.

## Runs

Queuing only adds work to the list. **Runs still start only from
Run now or an enabled schedule**, and the run's Planner / PM claims
the oldest queued task as before. While runs are paused (org or
project), issues still queue, but nothing starts.

## Runs and the issue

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
They are driven by `TASK_CLAIMED`, `RUN_FAILED` and `RUN_CANCELLED`
timeline events and serialized on the orchestrator's `github.issues`
queue.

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
  reopened, labeled, unlabeled, deleted, transferred) are handled by the
  orchestrator. Label events for other labels are ignored. An event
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
  webhooks. No LLM calls.

Both paths use an installation token scoped to the connected repo with
`issues: write` and `metadata: read`, minted through the org ↔
installation binding check. Trust checks fail closed: if GitHub can't
confirm who someone is, the issue isn't queued.

## Settings

Project settings → **Issue tracker** (GitHub Issues):

| Setting | Config key | Default |
|---|---|---|
| Approval label | `approvalLabel` | `mergecrew:ready` |
| Auto-queue issues opened by maintainers | `autoQueueMaintainerIssues` | off |
| Proposed label | `proposedLabel` | `mergecrew:proposed` |
| Most issues an agent run may file | `maxIssuesPerRun` | 5 (0 turns filing off, max 50) |

The proposed label must differ from the approval label.

## Setup

1. The GitHub App must be subscribed to **Issues** events (see
   [GitHub App setup](20-github-app-setup.md)). Without it only the
   reconcile pass queues issues, up to 15 minutes late.
2. Connect the repo and keep the GitHub Issues tracker that onboarding
   creates (or pick it under Project settings → Issue tracker).
3. Create the approval and proposed labels in the repo if you want them
   to show up in GitHub's label picker.
