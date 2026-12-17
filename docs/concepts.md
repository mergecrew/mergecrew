# Concepts

This page explains how Mergecrew thinks about your work: organizations and projects, runs, agents, the lifecycle file, tasks, changesets, the dev deploy and the human approval before production. Read it once before you set up your first project.

## How the loop fits together

A team of agents works on your repo on a schedule. Each run picks up one task, writes a change, opens a pull request and deploys it to your dev environment. You merge what you like. Production only changes when a person promotes it.

```mermaid
flowchart LR
    tasks["Tasks<br/>issues, typed tasks, new errors"] --> run{"Run<br/>schedule or Run now"}
    run --> agents["Agents<br/>plan, code, review"]
    agents --> pr["Pull request<br/>+ dev deploy"]
    pr --> merge["You review and merge"]
    merge --> promote["Ready to promote"]
    promote -- "Build release<br/>(a person decides)" --> prod["Production<br/>via your CI"]
    agents -. "follow-up issues" .-> tasks
```

## Organizations and projects

An **organization** holds your members, LLM providers, runner, spend limit and projects. Each member has one role:

| Role     | Can                                                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Viewer   | See projects, runs, changesets and costs.                                                                                     |
| Operator | Start runs, change project settings, approve inbox items, promote to production, pause runs.                                  |
| Admin    | Everything an operator can, plus change the spend limit and daily budget, roll back a promoted change and read the audit log. |
| Owner    | Everything, including managing the org itself.                                                                                |

A **project** is one repository plus the settings that tell agents how to work on it:

- a connected GitHub repository and the branch pull requests target ([Connect a repo](connect-repo.md))
- a dev deploy target, and a promotion strategy for production
- a lifecycle: which agents exist and what they may do (see [below](#the-lifecycle-and-mergecrewyaml))
- a schedule
- guardrails such as the blast-radius limits and risk-score gate ([Guardrails](guardrails.md))

You can add a read-only demo project to an org to look at a finished run before you connect anything.

## Runs

A **run** is one pass of the agents over your project. It starts in one of two ways:

- **On a schedule.** New projects run weekdays at 08:00 in the org's timezone. Change the cron, timezone or skip dates under Project settings → Schedule, or turn the schedule off to run only by hand.
- **Run now.** The button on the project page starts one run right away. **Run with options…** (**Run now…** on the Tasks page) lets you pick tasks, add an instruction for these runs only, choose a budget profile, set a lower dollar cap, or stop after the plan so you can read it before paying for the build. Several picked tasks become several runs, one after another, up to five per start.

A run only starts when the project is ready: a runner is connected, an LLM provider works, the repo and dev target are set, there's a lifecycle, runs aren't paused and the monthly spend limit isn't reached. The project page shows a checklist of anything missing, and the Run now button says why it's disabled. See [Run readiness](guardrails.md#run-readiness).

Each run works on one task: its planner (or PM) claims the next queued task.

## Agents and roles

An **agent** is a model with a role, a prompt, a set of tools (called skills), a budget and loop limits. Its **kind** decides which tools it can actually use:

- Planners, reviewers, discovery and PM agents only read the repo. In [backlog mode](#tasks-the-backlog) a planner or PM can also list and file issues.
- QA can also install dependencies and run the test suite.
- Post-deploy reporters (observation, design reviewer, bug triage) read and can file issues.
- Coders and engineers can edit files, run checks and commit. Their file skills are `repo.write_file`, `repo.edit_file`, `repo.delete_file` (files only, never folders) and `repo.move_file` (rename or move one file, never over an existing one). Deleting or moving a file follows the same path rules as writing it: a denied or do-not-touch path is refused on either side of a move.
- A doc writer can only change documentation files.

These limits apply even if a lifecycle lists more tools for an agent. The editor warns you when that happens. It also warns about `slack.post`: agents can't post to Slack yet, so an agent that lists it never gets it. (Slack alerts and digests for the org are separate and work.)

### Which agents run: the agent graph

Project settings → Agent graph decides how a run moves between agents:

| Setting          | What runs                                                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roster (default) | The full team: discovery → PM → backend and frontend engineers → QA → SRE deploys to dev → observation, design review, bug triage and doc writing. If QA's tests fail, the work goes back to the PM to revise the spec. |
| Careful          | Planner → coder → reviewer. The reviewer approves the diff or sends it back to the coder.                                                                                                                               |
| Fast             | Each workflow's agents run side by side, then the next workflow starts. No review pass.                                                                                                                                 |
| Custom           | Your own graph in YAML: nodes that point at agents, and edges between them.                                                                                                                                             |

If the graph names an agent your lifecycle doesn't define, Mergecrew uses its built-in definition.

### The reviewer loop

In the careful flow the pull request opens as a draft. When the reviewer asks for changes, the coder gets the feedback and tries again. The coder gets at most three passes in total. After that, the change goes to you as it is, with the reviewer's last comments on the run's timeline. When every reviewer approves, the pull request is marked ready for review and each verdict is posted on it.

You can add **specialist reviewers** that only run when certain files change, for example a security reviewer for `src/auth/**`. Give a `Reviewer` agent a `runWhen.changedPaths` list and add it to the workflow after the main reviewer. When no changed file matches, its step is skipped at no cost.

## The lifecycle and `mergecrew.yaml`

The **lifecycle** is your project's configuration for agents. It lists the agents with their prompts, skills, budgets and loop limits, plus the workflows that group them, budget profiles, and extra paths that need a human's approval.

You can manage it in three ways:

- **Lifecycle page.** Edit the YAML or the agents, or start from a template: `roster` (the default), `generic-careful`, `nextjs-vercel`, `python-render` or `go-fly`.
- **Org lifecycle templates.** Save a lifecycle once and reuse it across projects.
- **`mergecrew.yaml` in your repo.** Commit it at the repository root on the branch pull requests target. At the start of each run, Mergecrew reads it and saves a new lifecycle version if it changed. If the file exists, it wins over edits made on the Lifecycle page. A file that doesn't parse or fails the schema is ignored and the run keeps the last good version; the run page says why at the top. The file replaces the whole lifecycle, so one with only `runner:` or `build:` blocks is ignored this way: change those on the Lifecycle page, or commit the full file.

Every save creates a new version, and the Lifecycle page keeps the history.

Custom HTTP skills (`skills:`) can't authenticate yet. A custom skill that sets `authRef` still parses, but the editor warns about it and a call to the skill fails with a tool error instead of reaching your endpoint without credentials. Remove `authRef` to call the endpoint unauthenticated.

A short careful-flow lifecycle:

```yaml
version: 1
lifecycle:
  workflows:
    - id: multi-agent
      agents: [planner, coder, reviewer]
  human_gates:
    # On top of the built-in rules (CI, Dockerfiles, migrations, auth, billing…)
    sensitive_path_patterns: ['services/ledger/**']
agents:
  planner:
    kind: Planner
    description: Reads the repo and the task, then writes a plan.
    skills: [repo.read_file, repo.list_paths, repo.search]
  coder:
    kind: Coder
    description: Implements the plan, runs the checks, commits.
    skills:
      - repo.read_file
      - repo.write_file
      - repo.edit_file
      - repo.delete_file
      - repo.move_file
      - repo.list_paths
      - repo.search
      - repo.git.commit
      - build.run_typecheck
      - build.run_unit_tests
    budget: { usd: 4 }
  reviewer:
    kind: Reviewer
    description: Approves the diff or asks the coder for changes.
    skills: [repo.read_file, repo.list_paths, repo.search]
budgetProfiles:
  default:
    run: { usd: 10 } # every run stops at $10
  research:
    run: { usd: 4 } # tasks starting with [research]
```

New projects start from the full roster lifecycle, with a $10 cap per run, unless your org has its own default template. A task picks a budget profile when its text starts with the profile name in brackets, such as `[research] Compare the queue libraries`.

**Long steps.** Every model call re-sends the whole conversation, so old file reads get paid for again on each turn. Once a step's context passes 60k tokens, the oldest results of re-runnable reads (`repo.read_file`, `repo.search`, `repo.list_paths`, …) are cleared, so the model reads again if it needs them. On Claude (Anthropic API and Bedrock) the API does this with context editing; on other models Mergecrew replaces them with a one-line note that names the call. The last 6 results are always kept, and clearing happens in large chunks so the prompt cache keeps working. The step's transcript keeps every output in full. Tune it per agent with `contextTrim: { trigger: 60000, keep: 6, clearAtLeast: 20000 }`, or turn it off with `contextTrim: false`.

**Searching past runs (opt-in).** Mergecrew keeps a full record of every run: the timeline (plans, review verdicts, test and deploy results, failures), every tool call with its whole input and output, and review comments. Three read-only skills let an agent look through it:

- `history.search` finds past runs by keywords, such as `"TypeError" checkout` or `migration or schema`. You can narrow it to event types, an agent kind, a skill, one run or a start date. Each hit has a short snippet and a reference like `event:…`, `toolcall:…` or `comment:…`.
- `history.read` opens a reference: an event with the events around it, a run's events in order, a review comment with its replies, or the full output of one tool call. That last one also gets back a result that was cleared from a long step. Long output comes in pages, and a cut result says how to read the next one.
- `history.describe` says how much history there is, the dates it covers and which event types and agent kinds appear.

An agent only sees its own project's history. Output is capped in size, and secrets are replaced with `[redacted:…]`. No lifecycle or template includes these skills yet. To try them, add them to an agent's `skills:` list. Read-only kinds such as planners and reviewers can use them too.

```yaml
agents:
  planner:
    kind: Planner
    skills: [repo.read_file, repo.list_paths, repo.search, history.search, history.read]
```

### Plan and code in one step

A budget profile can also pick the workflow a run starts with. Small, well-specified tasks can then skip the separate planner: one coder step reads the task, decides the minimal change and makes it, and the reviewer checks it as usual.

```yaml
lifecycle:
  workflows:
    - id: multi-agent
      agents: [planner, coder, reviewer]
    - id: quick
      agents: [coder, reviewer]
budgetProfiles:
  quick:
    description: Small, well-specified issues. One Coder step plans and codes.
    workflow: quick
```

A task starting with `[quick]` (or a GitHub issue with the `quick` label, or a run started with the `quick` profile) runs the `quick` workflow. In a workflow without a planner or PM, the coder takes the task itself and gets its text where it would get the plan. With the careful graph, the run starts at the coder. Specialist reviewers run only if the workflow lists them.

Without `workflow:` a profile keeps the first workflow. Runs with no task queued and plan-only runs always use the first workflow, so discovery and planning work as before. The workflow must be one of `lifecycle.workflows`, or the lifecycle doesn't save.

## Tasks: the backlog

**Tasks** are the queue of work on the project's Tasks page. They come from:

- **You.** Type a task on the Tasks page.
- **GitHub issues.** A maintainer adds the `mergecrew:ready` label to an issue. You can also turn on auto-queue for issues that maintainers open. Labels and the auto-queue switch live under Project settings → Issue tracker.
- **Errors.** With an error tracker connected (Sentry, on sentry.io only for now), new error fingerprints become tasks.

Adding a task never starts a run. Runs still come only from the schedule or Run now.

**The tracker.** The issue tracker is GitHub Issues on the connected repository. Connecting the repo sets it up, and runs use the GitHub App unless you store a token. Linear isn't supported yet: a project that saved Linear earlier shows a note under Project settings → Issue tracker, and agents' tracker tools answer that Linear isn't supported, so they can't read or file issues until you save GitHub Issues.

**Order.** By default, the oldest task goes first. Set a **priority order** under Project settings → Issue tracker: a list of milestone or label names, most important first. Matching issues run in that order, lowest issue number first within each entry. Everything else follows, oldest first.

**Dependencies.** An issue whose body has a line like `Depends on: #12, #14` waits until those issues are closed. You can approve a whole sequence of issues at once, and each one queues when the issues before it are closed.

**What agents file.** Agents record follow-up work as GitHub issues with the `mergecrew:proposed` label, not in TODO files. Those issues wait until a maintainer approves them, so agents can't feed themselves work (unless you turn on queueing for backlog mode, below).

**Nothing queued.** In the careful flow, a run on a new project with no task has the planner look at the repo and propose three directions, then stop. Turn the one you like into a task.

**Backlog mode.** When the queue is empty, the project has a GitHub Issues tracker, and earlier runs have made changes, the planner (or PM) writes the backlog instead of code. It reads the mission, docs and code, lists the open issues so it doesn't file duplicates, and files up to **Most issues an agent run may file** (default 5) issues. Each issue has a goal, the files to change, steps, acceptance checks, and a `Depends on: #n` line when it builds on another issue. The run then stops: no coder, no pull request. The run is titled "Wrote N backlog issues". Agents never track plans, backlogs or TODO lists in markdown files in the repo, in any mode. A run started with an instruction, or with 0 as the issue limit, skips backlog mode.

By default, backlog issues get the `mergecrew:proposed` label and wait for a maintainer like any other agent-filed issue. Under Project settings → Issue tracker, **Queue the issues backlog runs file** (`queueBacklogIssues`, off by default) also gives them the approval label, so they're queued: only for this project and repo, and dependencies and the priority order still apply. **This lets the agents feed their own queue.** Later runs then work on issues no person reviewed, so turn it on only if you're fine with that.

## Changesets and pull requests

A **changeset** is the change a run produced: a branch, its commits, a short "why" paragraph, test results, cost and a risk score. The Changesets page lists them all.

Before anything leaves the runner, Mergecrew checks the diff against the project's blast-radius limits and scans it for secrets. A change that fails is marked **blocked** and no pull request is opened. Otherwise Mergecrew opens a pull request against your base branch. If the task came from an issue, the description ends with `Closes #<n>`. GitHub doesn't always act on that (for example, on a merge made by a workflow token), so Mergecrew also closes the issue itself once the pull request merges, and releases any issues that depend on it.

**Mergecrew never merges pull requests.** You review and merge them on GitHub as usual. A risky change also lands in the Inbox for a closer look ([Risk-score gate](guardrails.md#risk-score-gate)).

## Deploy to dev

Every project needs a dev deploy target, such as a GitHub Actions workflow or your own pipeline's dev URL. After a pull request opens, Mergecrew deploys its branch to dev. In the roster flow the SRE agent does this and posts the dev URL on the pull request. Then the observation agents smoke-check the URL, review a screenshot and look for new errors, and file an issue when something's wrong.

## The digest and the human gate

**Digests.** The Digests page lists each day's changesets with their PR, tests and cost. Its buttons don't ship anything themselves: **Promote** takes you to Ready to promote on the project page, **Roll back** (admins, on shipped changes) opens a revert pull request, the same as on the changeset page, and **Defer** only records your decision. At the end of the org's working hours, Mergecrew can also send the digest by email or Slack, if your instance has them set up. The email version starts with anything unusual, such as a cost spike or a blocked change.

**Ready to promote.** Once you've picked a promotion strategy, the project page lists changesets that are merged and deployed to dev but not yet in production. For each one, choose:

- **Approve** to include it in this release.
- **Defer** to keep it on dev for the next cycle.
- **Drop** to open a revert pull request on your base branch.

Then click **Build release**. Mergecrew cherry-picks the approved changes, in merge order, onto a new release branch. It then triggers your production pipeline in the way you picked under Project settings → Promotion strategy: push and let CI deploy, run a workflow, or push a tag. A project with one environment can choose single environment, and Build release then just marks the changes reviewed. When the run completes, the changes it included show as **Shipped** and leave the list, and admins can **Roll back** any of them. A run that hits a cherry-pick conflict or fails to trigger your pipeline leaves them in the list.

**Production is always a person's call.** Agents can't deploy to production: the agent loop refuses the production deploy tool outright. The only path to production is Build release, by an operator or above. Setting `production_promote` in `mergecrew.yaml` doesn't change this: it's saved but not applied. The same goes for `when` and `gate` on workflow transitions; runs don't evaluate them yet.

## Watching it work

- **Live** (project). Every active run is a lane, with the agent graph lighting up as work moves between agents. It also shows recently finished runs and the tasks up next.
- **Run page.** The timeline of one run as it happens: each agent step, its tool calls and model turns, the plan and review in formatted Markdown, cost per agent, and the budget profile in use.
- **Inbox** (org). Decisions waiting on a person. When an agent tries to change a path that needs approval (CI, Dockerfiles, infrastructure, migrations, auth or billing code, or your own `sensitive_path_patterns`), its run pauses until someone approves or rejects. Risk-score approvals show up here too.
- **Activity, Costs and Metrics** (org). A feed of events across projects, LLM spend, and run health over time.

## Where next

- [Getting started](getting-started.md) to set up your first project
- [Guardrails](guardrails.md) for spend limits, dry run and the other safety settings
- [LLM providers](llm-providers.md) and [Runners](runners.md) to choose models and where steps run
- [Architecture](internals/architecture.md) for how the services carry out a run
