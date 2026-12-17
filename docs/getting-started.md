# Getting started

This page gets you from a fresh clone to a running Mergecrew. Path A starts a demo in Docker so you can look around without any keys. Path B walks you through the setup wizard to point Mergecrew at a real repo.

If you want to change Mergecrew's own code, read [Development](development.md) instead.

## Path A: try it in five minutes

### What you need

- Docker with Compose v2 (Docker Desktop works)
- Git

You don't need Node, pnpm, an LLM key or a GitHub account.

### Start the stack

```sh
git clone https://github.com/mergecrew/mergecrew.git
cd mergecrew
docker compose -f docker-compose.full.yml up
```

The first start builds the images from your checkout, so it takes a few minutes. Later starts are much faster. The stack is ready when the `mergecrew-web` container logs that it's ready.

This starts everything on your machine:

- Postgres, Redis and MinIO (S3-compatible storage for transcripts)
- Two one-shot jobs: `migrate` applies the database schema, then `seed` creates the demo data
- The Mergecrew services: `api`, `orchestrator`, `runner`, `worker-cron` and `web`

Only the web app (<http://localhost:3000>) and the API (<http://localhost:4000>) are published, and only on localhost.

Want a local model too? Add `--profile with-ollama`. That also starts Ollama and pulls `qwen3:4b`, a download of about 2.5 GB.

### What the seed creates

- An organization called **Demo Org** (slug `demo`)
- A user, `demo@mergecrew.local`, who owns that org
- A read-only project, **Demo SaaS** (`demo-saas`), with one finished run already in it

The demo org is allowed to use the stack's built-in runner, so it can run work without extra setup.

### Look around

Open <http://localhost:3000>. You're signed in as the demo user automatically, and you land on the demo org's **Today** page. A **Welcome to mergecrew** card lists the setup steps for your own project; you'll use it in Path B.

The top bar shows **DEMO MODE · zero LLM keys**. In demo mode every agent step returns canned output instead of calling a model. That's why nothing here needs a key.

Open **Demo SaaS** from **Projects** (or click **Or revisit the demo project →** on the welcome card). A short guided tour starts on your first visit. It points out:

1. The project header and its **DEMO** chip
2. The latest run
3. The changesets the run produced, and how production waits for your approval
4. The **Lifecycle** page, where the agents are configured
5. **Set up your own project →**, which opens the setup wizard. On this stack the wizard says up front that it can't do real work, and why (see [Pick a stack for real work](#pick-a-stack-for-real-work)).

Click **Replay tour** on the demo banner to see it again.

Then open the seeded run. Three agents worked on it: Planner, Coder and Reviewer. The **Story** tab tells you what each one did. The **Raw** tab lists the agents with their tokens and cost, plus every event the run recorded. The run produced one changeset, "Fix `/healthz` regression on the API service", which is already deployed to dev.

The demo project is read-only. Its settings and lifecycle can't be edited, and it has no **Run now** button. To start runs of your own, set up a project (Path B).

### Stop or reset

```sh
docker compose -f docker-compose.full.yml down      # stop, keep data
docker compose -f docker-compose.full.yml down -v   # stop and delete all data
```

### Before you go further

- This stack uses public dev secrets and signs every visitor in as the demo user. Keep it on your own machine. To run Mergecrew for real, see [Self-hosting](self-hosting.md).
- Compose reads a `.env` file in the checkout if one exists. If you copied `.env.example` to `.env` for development, its `MERGECREW_DEMO_MODE=0` turns demo mode off for this stack too.

## Path B: set up your own project

The setup wizard connects Mergecrew to a model, a runner and a repo. Open it with **Set up your own project →** on the demo project, **Continue setup** on the Today page, or **Setup** in the sidebar. It lives at `/orgs/<your-org>/onboarding`.

### Pick a stack for real work

On the Path A stack, two things stop real work:

- Demo mode is on, so every agent step, in every project, returns canned output. To turn it off, start the stack with `MERGECREW_DEMO_MODE=0 docker compose -f docker-compose.full.yml up`.
- The stack has no GitHub App configured, so it can't reach your repos.

For real runs, use a setup with a GitHub App: a local [development setup](development.md) or a [self-hosted install](self-hosting.md). [Connect a repo](connect-repo.md) explains how to create the App.

The wizard checks both. While demo mode is on, or no GitHub App is configured, it shows a banner at the top with the next step for real work, and keeps the **DEMO MODE** badge in the top bar. On the Path A stack you can click through the steps, but the repo step can't complete: there's no App to install, and a repo typed in by hand is refused in demo mode.

### Use a practice repo first

Don't start on your own codebase. Fork [mergecrew-sample-app](https://github.com/mergecrew/mergecrew-sample-app), a small Next.js app with one deliberate bug, and connect the fork. You can then watch the whole loop fix the bug without risking real code.

### Walk through the wizard

The wizard has six steps, in this order. Each row shows its real state, computed from what's saved. You can close the browser and pick up where you left off. To change a finished step, click **Change** on its row.

1. **Add an LLM provider.** Pick Anthropic, OpenAI, AWS Bedrock or Ollama and paste a key (or, for Ollama, an endpoint URL). Saving makes a one-token test call. A key that doesn't work is rejected with the provider's reason, and nothing is saved. See [LLM providers](llm-providers.md).
2. **Connect a runner.** The runner is where agents edit code and run your tests. If your org may use the built-in runner, pick **Built-in runner** on the runner profile page. Otherwise, run your own runner: one container on any machine with Docker. The wizard shows the command. This step completes only once runs could actually use the runner, so a self-hosted runner has to check in first. A runner that hasn't checked in for 15 minutes counts as offline: the step goes back to pending and says when it was last seen, and runs don't start until it's back. See [Runners](runners.md).
3. **Create your first project.** Give it a name and a URL slug.
4. **Connect a repo.** Click **Install GitHub App**, grant it the repo on GitHub, then pick the repo from the list. Mergecrew opens its pull requests there. The button only shows when this deployment has its own GitHub App; otherwise the step lists the variables to set on the API. If the install fails, a banner on the step says why ([Connect a repo](connect-repo.md#if-the-install-doesnt-finish)).
5. **Add a dev deploy target.** This tells Mergecrew where merged changes land in dev. The wizard defaults to **External CI/CD**: paste the URL your existing pipeline deploys to. GitHub Actions is in project settings; Vercel, Netlify, Render and AWS only for orgs the deployment's operator allows ([Pick an adapter](connect-repo.md#pick-an-adapter)).
6. **Set the prod promotion strategy.** Pick how dev reaches production: a release branch your CI deploys automatically, a release branch plus a manual workflow, tags, a single environment, or **I'll configure this later**.

The demo org is already allowed to use the built-in runner. An org you create yourself (**New organization** in the user menu) starts with no runner. The deployment's operator has to trust it for the built-in runner, or you connect your own. [Runners](runners.md) covers both.

If the org has more than one project, the project steps apply to the oldest one, and the wizard names it.

### Give the agents their first task

When all six steps are done, the wizard asks **What should mergecrew work on first?** Describe one small, concrete change, such as "add a /healthz endpoint and a smoke test that hits it". Then click **Save and run**.

Above the button, the card lists what the run will do, read from the project's own settings: the per-run spend cap in its lifecycle (new projects start at $10), how many agents the lifecycle has (the default `roster` lifecycle has ten, and a run can call several of them), and the schedule, which is already on for new projects. In demo mode it says the run returns canned output instead.

The task is queued, the first run starts, and you land on the run page to watch it. If the run can't start, the reason shows under the form. Fix it, then click **Try the run again**; it reuses the task you already saved.

### After the first run

- **Review the result.** The changeset appears under **Changesets**, and the pull request is on your repo.
- **Watch work happen.** **Live** shows each active run as a lane and highlights the agent at work.
- **Queue more work.** Add tasks on the **Tasks** page. Queued tasks run oldest first. Tasks that come from GitHub Issues can follow a priority order you set under **Project settings → Issue tracker**.
- **Run on a schedule.** New projects run on weekdays at 08:00 in the org's time zone. Change the time under **Project settings → Schedule**, or click **Run now** on the project page.
- **Check spend.** A monthly spend limit is on for every org by default. See it under **Org settings → Monthly spend limit**, and read [Guardrails](guardrails.md) before you add a paid key.

If a run can't start (no runner, no model, no repo, no dev target, or no spend left this month), the project page says what's missing and **Run now** stays disabled until it's fixed.

## Next steps

- [Concepts](concepts.md): runs, tasks, changesets, digests and lifecycles in plain words
- [Connect a repo](connect-repo.md): create the GitHub App and connect repositories
- [LLM providers](llm-providers.md): add keys, choose models and set up profiles
- [Runners](runners.md): use the built-in runner or bring your own
- [Troubleshooting](troubleshooting.md): what to do when something doesn't work
