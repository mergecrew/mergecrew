# Guardrails

Guardrails limit what agents can spend and change, and let you stop them quickly. This page covers each one: what it does, where to set it and its default.

| Guardrail                                   | Scope           | Where                              | Default                              |
| ------------------------------------------- | --------------- | ---------------------------------- | ------------------------------------ |
| [Monthly spend limit](#monthly-spend-limit) | Org             | Org settings → Monthly spend limit | On, $100 per month                   |
| [Spend forecast](#spend-forecast)           | Org             | Org settings, org overview         | Always on                            |
| [Pause and resume](#pause-and-resume)       | Org or project  | Org overview, project page         | Not paused                           |
| [Run readiness](#run-readiness)             | Org and project | Project page checklist             | Always on                            |
| [Dry run](#dry-run)                         | Project         | Project settings → Dry run         | Off                                  |
| [Blast-radius limits](#blast-radius-limits) | Project         | Project settings → Blast radius    | 25 files, 1000 lines, secrets denied |
| [Risk-score gate](#risk-score-gate)         | Project         | Project settings → Risk score      | Threshold 50                         |
| [Auto-merge](#auto-merge)                   | Project         | Project settings → Risk score      | Off                                  |
| [Rollback](#rollback)                       | Changeset       | Changeset page, Digests page       | Admins only                          |
| [Anomaly digest](#anomaly-digest)           | Project         | Account → Daily digest email       | Off                                  |

Some protections don't depend on any setting. Agents can never write or commit secrets such as `.env` files, keys and credential files. An agent's change to CI config, Dockerfiles, infrastructure code, migrations, or auth or billing code pauses the run until someone approves it in the Inbox. Agents can't deploy to production at all (see [Concepts](concepts.md#the-digest-and-the-human-gate)).

## Monthly spend limit

The monthly spend limit caps what one organization spends on model calls in a calendar month, across all its projects and providers. It's on from the day the org is created, at $100.

**Where:** Org settings → Monthly spend limit. Admins can set a new amount, reset to the default, or turn the limit off (after confirming). Turning it back on restores your last amount. Changes apply at the next check, with no restart.

**What counts:** the estimated cost of every model call the org's runs and [evals](evals.md) make. Cached input is counted at its cheaper cache rate. A model with no known price is counted at the provider's highest rate, never as free.

**The month** is in UTC. The limit resets at 00:00 UTC on the 1st, whatever your org's timezone.

**When the limit is reached:**

- New runs don't start. Run now is refused with a message that says when the limit resets, and scheduled runs are skipped. Queued runs of a Run now batch are cancelled.
- Runs in progress stop before their next model call and fail. Pull requests they opened get a comment and are closed, and their changesets are marked blocked. The branches stay on the remote.
- The org overview, project page and Runs page show a banner.

A call that's already in flight finishes, so spend can go over by at most one model call per running step.

The same setting is available through the API, for admins:

```sh
PATCH /v1/orgs/<org>/spend-cap
{ "monthlySpendCapUsd": 300 }   # set a limit
{ "monthlySpendCapUsd": null }  # back to the default
{ "unlimited": true }           # turn it off
```

### Other spend limits

- **Daily budget** (Org settings → Daily LLM budget): an optional cap per UTC day. It's off by default. When it's reached, new agent steps are refused.
- **Per-run cap:** new projects' lifecycle stops every run at $10 (`budgetProfiles.default.run.usd` in `mergecrew.yaml`). A run that hits it fails with "budget cap reached", and its pull requests are closed the same way. The Run now dialog can set a lower cap for one start, up to $500, but never a higher one.
- **Per-agent budgets and loop limits:** each agent has a budget per step and per run. By default it also gets at most 16 model turns and 40 tool calls per step. Set these per agent in the lifecycle.

## Spend forecast

The forecast warns you before the monthly limit stops your runs. It takes the average daily spend over the last 7 full UTC days (today isn't counted yet) and projects it to the end of the month:

```
projected month-end = spent this month + 7-day daily average × days left
```

**Where:** Org settings → Monthly spend limit shows the 7-day average and the projection. When the projection is over the limit, it also shows by how much and around which day you'll reach it. The org overview has a Monthly spend limit tile with the same projection and an **Adjust limit** link.

The forecast only informs you; it never blocks a run. It's a straight line, so it lags a sudden change by a few days and doesn't know about weekends or one-off spikes.

If the forecast is over the limit, lower the budget of the agent that spends most (`agents.<name>.budget` in the lifecycle), route planners and reviewers to a cheaper model ([LLM providers](llm-providers.md)), pause projects that aren't worth it this month, or raise the limit if the spend is worth it.

## Pause and resume

Pausing stops new runs right away, without revoking any keys. Use it when a project keeps failing, during a budget freeze, or while a model provider has an outage.

**Where:**

- **One project:** click **Stop runs** on the project page. You can add a reason, which everyone will see. Click **Resume runs** to undo.
- **Whole org:** click **Stop all org runs** on the org overview. While the org is paused, every project shows a banner, and lifting a project's own pause has no effect.

Operators and above can pause and resume. Every pause and resume goes in the audit log with who did it and the reason.

**While paused:**

- Scheduled runs, Run now and queued runs don't start. A queued run is cancelled with the reason "paused", and so are the runs still waiting in its batch.
- Bring-your-own runners stay connected but get no new steps while the org is paused.
- Runs already in progress keep going. To stop one too, cancel it from its run page.
- GitHub issues still queue as tasks, but nothing picks them up.
- Mergecrew doesn't [merge its pull requests](#auto-merge).
- Daily digest emails aren't sent for paused projects.

A pause lasts until someone resumes it. If you only want runs to stop starting on their own, turn the schedule off under Project settings → Schedule instead. Run now keeps working then.

## Run readiness

Before a run starts, Mergecrew checks that it can actually work. The project page shows a setup checklist of anything missing, and the Run now button says why it's disabled. Run now and the scheduler use the same check, so the reason you see is the reason a run was refused.

A run is blocked when:

- it's the read-only demo project
- runs are paused for the org or the project
- the org has no usable runner: none picked, the built-in runner isn't available to it, or no bring-your-own runner has checked in yet ([Runners](runners.md))
- no LLM provider has a key (or, for Ollama, an endpoint), or the LLM profile points at no configured provider ([LLM providers](llm-providers.md))
- the monthly spend limit is reached
- the project has no repo, or its repo can't be reached any more ([Connect a repo](connect-repo.md))
- the project has no dev deploy target or no lifecycle

A blocked scheduled run is skipped and logged. Nothing is queued to run later.

## Dry run

With dry run on, agents do all their work, but nothing leaves Mergecrew: no push, no pull request, no deploy, no issue labels or comments, no messages. Use it during your first week on a repo, or after a big lifecycle change, to read what agents would do before anything reaches GitHub.

**Where:** Project settings → Dry run. It's off by default, and operators can change it. A run keeps the setting it started with; changing it affects the next run.

**What you get:** a changeset with a **DRY RUN** badge, its title, summary, test results and cost. The diff view needs a pull request, so it stays empty. To see what changed, read the run's timeline, which records every file the agents wrote and every command they ran.

**Keep in mind:**

- Dry run still spends money on model calls. Pair it with a low per-run cap.
- The blast-radius and risk-score checks only run before a push, so they don't run in dry run.
- Agent tools that write outside Mergecrew (open or comment on a pull request, deploy, file or comment on an issue, post to Slack, send email, and custom HTTP skills marked `write_external` or `irreversible`) are skipped. The agent gets a "dry run: skipped" result and carries on. Commits stay in the run's workspace, and read-only web fetches still run.
- A task picked up from a GitHub issue is still read, so a closed or already-claimed issue still cancels the run, but it gets no label or comment.
- You can't turn a dry-run changeset into a real pull request later. Turn dry run off and run the task again.

## Blast-radius limits

The blast-radius limits stop a change that's too big or touches forbidden files. They run after the agents finish and before anything is pushed.

**Where:** Project settings → Blast radius. Operators can change it, and the next run uses the new values.

| Setting           | Default      | Meaning                                                                      |
| ----------------- | ------------ | ---------------------------------------------------------------------------- |
| Max files changed | 25           | Files the change may touch. A binary file counts as one file and zero lines. |
| Max lines changed | 1000         | Added plus deleted lines across the diff.                                    |
| Denied paths      | Secret files | Globs no changed file may match.                                             |

The default denied paths are the secret files: `.env` files (except examples and templates), keys and certificates, credential files and Terraform state. Agents can't write those anyway.

**When a change goes over the size limits:** it is still pushed, as a draft pull request that waits for approval. Auto-merge never merges it on its own.

**When a change touches a denied path:** the changeset is marked **Blocked**, and nothing is pushed, opened or deployed. Mergecrew keeps the diff. The changeset page shows which file matched which deny-list rule, and an admin can:

- **Look at the change:** the kept diff, file by file.
- **Open the pull request anyway:** Mergecrew applies the kept diff to the base branch in a throwaway clone (it never runs any of it), runs the same secret scan as every push, and opens a draft pull request held by an approval request. A change to secret files (keys, `.env`, credentials) is never opened this way. Changes to `.github/workflows/` also need the App's Workflows permission, which we recommend leaving off; download the patch and apply those yourself. Safe to retry: if an earlier attempt pushed the branch but didn't finish, the retry opens the pull request; if the branch on GitHub holds a different change, Mergecrew leaves it alone and says so.
- **Download .patch:** the kept diff as a file, to apply with `git apply`.
- **Run the task again:** the task goes back in the queue (for a GitHub issue, the same as re-adding the approval label) and the changeset is dismissed.
- **Dismiss:** mark it handled.
- **Open guardrail settings:** jumps to the deny-list. There is no one-click removal of a deny rule; edit it on purpose.

Changes blocked before Mergecrew kept blocked diffs have no diff to show: run the task again or dismiss them. For those blocked by the old size rule, **Raise the limit to fit this change** sets the limits to fit (lines rounded up to the next 500, files to the next 5) after a confirmation that shows old and new values. Every change to these limits is in the audit log.

**Tuning:**

- For a monorepo, raise the limits to 60–80 files and 3000–5000 lines.
- To keep agents out of one area, deny it (`**/apps/billing/**`) rather than raising limits for everyone.
- To make tests human-only, deny `**/test/**` or `**/__tests__/**`. Agents can still run tests, just not change them.
- Large lockfile updates may need a higher line limit.

Database migrations aren't denied by default, since engineers need to ship them. An agent's change to a migration pauses for approval instead.

## Risk-score gate

The risk score flags a change that's allowed but deserves a closer look. Every change that opens a pull request gets one:

```
score = files changed + lines changed × 0.1 + 10 × sensitive files
```

A sensitive file is one that matches the project's sensitive paths. New projects start with CI config, Dockerfiles and compose files, infrastructure code, `mergecrew.yaml`, migrations, auth and billing code, lockfiles, `config/` and `*.sql`.

**Where:** Project settings → Risk score sets the threshold and the sensitive paths. Operators can change them. The default threshold is **50**.

**When the score is above the threshold:** the change lands in the Inbox with its score breakdown, and auto-promote rules skip it. Approving or rejecting in the Inbox records your decision. The pull request stays open, so merge or close it on GitHub.

Picking a threshold: at **50**, a typical change of 5–10 files and a few hundred lines passes, while a 30-file refactor or a small change to a sensitive file doesn't. Use **20** for your first weeks on a repo, **200** once you trust the agents, or **0** to look at every change.

If the same kind of change keeps getting flagged, check the breakdown. Lots of files from a mechanical rename? Lines from generated files or lockfiles? A sensitive path that's too broad? Fix the cause rather than raising the threshold.

**Auto-promote rules** (Project settings → Auto-promote) mark a matching change, such as a docs-only diff, as shipped with no one deciding. They don't merge the pull request or deploy anything. A change above the risk threshold, or one that touches `mergecrew.yaml`, is never auto-promoted.

## Auto-merge

With auto-merge on, Mergecrew merges its own pull requests once they're approved, green and low-risk. It's off by default.

**Where:** Project settings → Risk score → **Merge mergecrew's pull requests**. Operators can change it. It works on projects connected to GitHub.

**Rules.** Every couple of minutes Mergecrew looks at its open pull requests from the last 14 days and squash-merges one that:

- is open, not a draft, targets your base branch and comes from the change's `mergecrew/` branch,
- was approved by the reviewer (the latest review approved it and marked it ready for review), and its run finished,
- has checks, and all of them passed. A pull request with no checks at all isn't merged,
- has no Inbox approval waiting or rejected,
- has a risk score at or under the threshold, counting any commits pushed after the pull request opened,
- doesn't touch CI config (`.github/`, `.gitea/`, `.forgejo/`, `.gitlab-ci.yml`), package manager config (`.npmrc`, `.yarnrc`, `.yarnrc.yml`), `CODEOWNERS`, Mergecrew's own config, or any of the project's sensitive paths.

It merges at most one pull request per project per pass. If the pull request changed since Mergecrew looked, or GitHub says it can't be merged (for example a required review or check is missing), it's left alone and tried again on the next pass. Your branch protection rules still apply. To have each pull request tested against the latest base branch before it merges, turn on "Require branches to be up to date before merging" in branch protection. Every merge shows on the change's timeline as **Merged by mergecrew**.

**Pull requests that fall behind.** When another pull request merges first and touches the same lines, a Mergecrew pull request conflicts with the base branch: GitHub runs no checks on it, so it would never merge. When the other pull request merges cleanly but changes something this one's tests rely on (say, a value a new test pins), there's no conflict, but CI, which tests the pull request merged with its base, fails and the pull request stays red. On the same pass, Mergecrew starts a short **branch update** run for either kind (at most one per pass, one at a time per pull request):

- The runner checks out the pull request's branch and merges the base branch into it. It never rebases or force-pushes.
- A Coder resolves the conflicts with both sides in view. Values the tests pin (snapshots, hashes, counts) are re-recorded from a real test run of the combined code, never copied from one side. It runs the tests and typecheck and commits. If the merge was clean, it runs the checks; when CI had failed, it fixes what the base change broke the same way.
- The branch is pushed only when the merge is finished and the checks passed. The new head then goes through the same reviewers as a normal round, looking only at what the update changed. Auto-merge merges it once they approve and CI is green; an approval of the old head doesn't count.
- If the Coder can't resolve it (`PLAN_GAP`) or the reviewers don't approve, or after 3 failed attempts on the same head, Mergecrew stops and posts on the pull request's issue with the needs-owner label. The pull request is left as it was.

A pull request whose CI failed is only updated when its branch is behind the base branch (the base has commits the branch doesn't). If the branch already has everything in the base, the failure is the pull request's own and Mergecrew leaves it alone. For failing CI it tries once per pair of branch head and base: if that attempt fails, it hands the pull request back right away instead of retrying.

It only updates its own approved pull requests from finished runs, and never a branch a person pushed to. Branch update runs count toward the spend limit and stop while runs are paused, like any run. They show on the Live page and the changeset's timeline. Choose when Mergecrew updates in `mergecrew.yaml`:

```yaml
autoMerge:
  updateBranches: behind # conflicting (default) | behind | off
```

| Setting                 | Updates a pull request that                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `conflicting` (default) | conflicts with the base branch, or whose CI failed while it is behind the base branch                     |
| `behind`                | does either of those, or is merely behind a base your branch protection requires it to be up to date with |
| `off`                   | never                                                                                                     |

**Why Mergecrew merges instead of a workflow.** A pull request merged by a GitHub Actions workflow with its `GITHUB_TOKEN` doesn't start any workflows, so CI and deploys on the base branch don't run, and `Closes #n` doesn't close the issue. Mergecrew merges with its GitHub App, which you already installed with permission to write contents and pull requests, so the merge behaves like a person's: your workflows run and linked issues close. You don't need to add any secrets.

## Rollback

Rollback undoes a shipped change by opening a revert pull request.

**Where:** the **Roll back** button on a changeset's page, also shown on the Digests page. Only admins see it, and only on a changeset marked **Shipped** whose pull request was merged. Shipped means a Build release (or Mark reviewed) run that included it completed, or an auto-promote rule matched it. Project settings → Recent rollbacks lists the last three.

**What happens:**

1. Mergecrew opens a pull request titled `Revert "<original title>"` against your base branch.
2. The changeset becomes **Rolled back** and links to the revert pull request. The button won't fire twice.
3. The rollback goes in the audit log and on the project timeline.

The revert pull request isn't merged for you. Review it and merge it, or close it if you'd rather fix forward.

**Database migrations.** If the original change touched migration files, Mergecrew warns you before you confirm. A revert removes the migration file but doesn't undo the schema change on databases where it already ran. Write a follow-up migration for that.

Rollback also can't undo side effects that already happened, such as data scripts, sent webhooks or changes in other repos.

To remove a change that's merged but not yet promoted, use **Drop** in the project's Ready to promote list instead. It opens a revert pull request on your base branch and removes the change from future releases.

## Anomaly digest

The daily digest email starts with anything unusual from the day, so you don't have to watch dashboards. Turn it on under Account → Daily digest email. It goes out after the org's working hours end, one per project, if your instance has email set up. A day with no changes and no anomalies sends nothing.

| Highlight         | When it shows                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Cost spike        | The project spent more than twice its 7-day daily average today.                                           |
| Blocked changeset | A change hit the blast-radius limits.                                                                      |
| Risk gate hit     | A change's risk score went over the threshold.                                                             |
| Rollback          | Someone rolled back a change.                                                                              |
| File spike        | One change touched more than twice the project's usual number of files (needs at least 5 earlier changes). |
| Eval regression   | Today's eval pass rate dropped more than 10% below its 7-day median ([Evals](evals.md)).                   |

The section only appears when something fired. The thresholds are fixed in code today, in `apps/orchestrator/src/digest-anomalies.ts`.

If the same highlight repeats every day, it's a signal. An unresolved risk-gate item is still waiting in the Inbox. A repeating cost spike means it's time to look at the [spend forecast](#spend-forecast). A repeating blocked change usually means the denied paths or limits don't fit the project.
