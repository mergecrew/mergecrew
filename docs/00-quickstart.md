# Quickstart: see mergecrew in 5 minutes

This guide takes you from `git clone` to clicking through a completed multi-agent run on the bundled demo project. Everything runs locally in Docker; no cloud account, no paid API key, no OAuth setup. You don't have to trigger a run to see the value — a sample run ships pre-baked so the UI is non-empty on first boot.

If anything in here doesn't match what you see, jump to the [troubleshooting](#troubleshooting) table at the bottom.

## What is mergecrew?

mergecrew runs an **agentic development lifecycle** against your repo on a schedule. A team of agents picks what to work on, scopes it, implements and tests it, deploys it to dev and proposes a changeset for your review. New projects start on the full-roster lifecycle (Discovery → PM → engineers → QA → SRE → observation); a lighter planner → coder → reviewer flow is one click away on the Lifecycle page. Nothing reaches production without your approval unless you write auto-promote rules for it.

The Today page surfaces five things: the day's run, pending approvals, open changesets, recent activity, and the per-org setup checklist while you're still onboarding.

## Prereqs

| Tool | Why | Install |
|---|---|---|
| Docker (with compose v2) | Runs the whole stack | [Docker Desktop](https://www.docker.com/products/docker-desktop/) |
| Git | Clone the repo | most systems already have it |
| `curl` | Sanity-check health endpoints (optional) | most systems already have it |

No Node, no pnpm, no Postgres install. The container build pulls a working pnpm + Node 26.

If you're a *contributor* who wants to hack on the code with hot reload, follow `README.md`'s **Hacking on the code** section instead — that path uses `pnpm dev` against host-installed Node + Postgres in Docker.

## 1. Clone and start the stack

```sh
git clone https://github.com/mergecrew/mergecrew.git
cd mergecrew
docker compose -f docker-compose.full.yml --profile with-ollama up
```

What this does:

1. Brings up Postgres (with pgvector), Redis, MinIO (S3-compatible).
2. Brings up Ollama and pulls `qwen3:4b` (~2.5GB, supports tool use; one-time, ~5 min on a typical home connection).
3. Builds and starts every mergecrew service: api, orchestrator, runner, worker-cron, web.
4. Runs Prisma migrations and seeds a `demo` org + `demo@mergecrew.local` user + a read-only `demo-saas` project on the **careful** multi-agent profile, plus one **pre-baked completed run** so the UI has something to render.

If you have an Anthropic or OpenAI key handy, drop the `--profile with-ollama` flag — the stack will boot in ~30s instead of ~5min, and you'll plug your key in later.

Wait for the log line `mergecrew-web | ✓ Ready in NNNms`. The stack is up.

## 2. Land in the demo project

```
http://localhost:3000
```

`MERGECREW_DEV_AUTO_LOGIN=true` is on by default, so you sign in directly as the seeded demo user and land in the `demo` org's demo project at `/orgs/demo/projects/demo-saas` — a read-only sandbox prepopulated with a completed multi-agent run, three agent steps, a changeset, and the timeline events a real run produces.

A guided **coachmark tour** (`react-joyride`-style overlay, powered by `driver.js`) auto-starts on first visit and walks you through:

1. The project header (`DEMO` chip + read-only banner)
2. The latest run card
3. The changesets the run produced, and how promotion to production waits for you
4. The lifecycle YAML link
5. The **Set up your own project →** CTA that drops you into the wizard

Skip or replay anytime via the **Replay tour** link on the read-only banner. The tour is gated on the `Project.demo` flag (#437) and tracked in `localStorage`.

The amber **Demo mode** banner along the top of every page makes the `MERGECREW_DEMO_MODE=1` state unambiguous: agent steps are routed through a deterministic stub, no LLM is contacted, and the demo project accepts trigger-run requests so you can watch the whole loop fire without setup.

## 3. Click through the seeded sample run

The Today tab on `/orgs/demo/projects/demo-saas` lists one recent run — open it.

The run-detail page renders the **Agents** card with three rows: **Planner**, **Coder**, **Reviewer** — matching the careful flow. Click any agent row to see its transcript, token spend, and (for the planner) its markdown plan.

```
Run · demo-saas · 1h ago · done
┌─ Agents ─────────────────────────────────────────────┐
│  Planner    done    2,810 tok   $0.08                │
│  Coder      done   17,300 tok   $0.51                │
│  Reviewer   done    5,120 tok   $0.06   ✓ approved   │
└──────────────────────────────────────────────────────┘
┌─ Changeset ──────────────────────────────────────────┐
│  Fix /healthz regression on the API service          │
│  status: dev_deployed · risk: low · branch: sample/… │
└──────────────────────────────────────────────────────┘
```

The **Timeline** tab shows the underlying event stream — `RUN_STARTED`, `WORKFLOW_STARTED`, three pairs of `AGENT_STEP_STARTED` + `AGENT_STEP_COMPLETED`, `PLAN_PROPOSED`, `REVIEW_APPROVED`, `CHANGESET_OPENED`, `CHANGESET_DEV_DEPLOYED`, `WORKFLOW_COMPLETED`, `RUN_COMPLETED`. This is the canonical record of what the agents did.

The **Changesets** tab shows the resulting changeset. The seed ships it as `dev_deployed` so you can see the full lifecycle from proposal through dev deploy.

## 4. Trigger your own run on the demo

Under the default compose env, `MERGECREW_DEMO_MODE=1` routes every agent step through a deterministic stub instead of an LLM. The backend's read-only guard (#438) makes a single exception for this mode so the demo project accepts new runs — that's how the FTE stays clickable without any API keys.

From `/orgs/demo/projects/demo-saas` click **Run now** on the project header (only visible under demo mode). The page redirects to the new run's detail view; watch the **Timeline** tab fill as the Planner emits a canned plan, the Coder produces a placeholder changeset, the Reviewer emits a `VERDICT: approve`.

In production deployments — `MERGECREW_DEMO_MODE` unset — the demo project is fully read-only (#438) and the trigger-run button is hidden (#439). Set up your own project to see real runs.

## 5. Set up your own project with the wizard

The **Set up your own project →** CTA on the demo's read-only banner opens the setup wizard at `/orgs/demo/onboarding`. While setup is unfinished, the org sidebar also has a **Setup** entry and the org dashboard shows a setup card; both lead back here. The wizard lists its steps in order (the same list the API reports at `GET /v1/orgs/:slug/onboarding`):

1. **Add an LLM provider**: Anthropic, OpenAI, AWS Bedrock or Ollama, inline. Saving makes a one-token test call; a key that doesn't work is rejected with the provider's reason and nothing is saved.
2. **Connect a runner**: where agent steps run. On this compose stack the `demo` org may use the **built-in runner**; pick it on the runner profile page. An org you create yourself starts with no runner: either [trust it for the built-in runner](#runners-built-in-or-your-own) or connect your own (the wizard shows the `docker run` command). The step completes once runs could actually use the runner: a self-hosted runner has to check in first.
3. **Create your first project**: a name and a URL slug.
4. **Connect a repo**: install the Mergecrew GitHub App on the repo, then pick it from the list. This needs a GitHub App configured for your deployment; see [20-github-app-setup.md](03-infrastructure/20-github-app-setup.md).
5. **Add a dev deploy target**: where merged changes land in dev. The wizard defaults to **External CI/CD**, which just records the URL your existing pipeline deploys to; GitHub Actions, Vercel, Netlify, Render, Fly.io, Railway and AWS adapters are in project settings.
6. **Set the prod promotion strategy**: how dev reaches production (auto-deploy from a branch, a manual workflow, tags, a single environment, or decide later).

Each row shows its real state: finished steps stay checked wherever they are, and **Change** reopens one. Completion is computed from the database (ignoring the demo project), so you can close the browser and pick up where you left off. If your org has several projects, the project steps apply to the oldest one, and the wizard names it.

When every step is done, the wizard asks **What should mergecrew work on first?** Describe one small, concrete task and click **Save and run**: the task is queued and the first run starts, and you land on its live timeline. If the run can't start, the reason shows inline and **Try the run again** reuses the saved task.

A "Or skip for now — explore the demo project →" link in the wizard footer takes you back to the sandbox without losing your place.

## 6. Point it at a real repo

To try the loop on a throwaway codebase first, fork [**mergecrew-sample-app**](https://github.com/mergecrew/mergecrew-sample-app): a small Next.js app with one deliberate bug and a ready `mergecrew.yaml`. Then, in the wizard (or later from project settings):

1. **Create a project**, e.g. name `Sample app`, slug `sample-app`.
2. **Connect a repo**: install the GitHub App on your fork and pick it.
3. **Add a dev deploy target**: External CI/CD with your dev URL, or one of the adapters.
4. **Set the promotion strategy**: "decide later" is fine to start.
5. **Run now** from the project overview, or let the schedule run it: weekdays at 08:00 by default; change the time and time zone in project settings → **Schedule**. If something is still missing (a runner, an LLM provider, a repo, a dev target, or spend left this month), the project's Status tile and checklist say what, and Run now stays disabled until it is fixed.

Review the resulting changeset from the Changesets tab; the pull request is on your fork.

🎉 That's the loop: plan → build → review → deploy to dev, agent-driven, on a real codebase.

## The demo project (`demo-saas`)

An org can have its own `demo-saas` project (`Project.demo === true`, #437). It's opt-in (#955): tick **Include a demo project to explore** when creating the org, or click **Add demo project** on the empty projects page later. Operators can remove it from the demo's **Project settings → Delete demo project**; only demo projects can be removed that way, and it can be added back anytime. It contains a completed planner → coder → reviewer run with three agent steps, one changeset, and the full set of timeline events a real run produces. It's the anchor for the coachmark tour and the FTE landing target.

**Read-only by default.** In production-style deployments the backend rejects mutations (`POST /runs`, lifecycle edits, settings writes, etc.) with `403 demo_project_readonly`. The UI mirrors this by hiding mutation controls and showing a "DEMO" chip. `MERGECREW_DEMO_MODE=1` (the local-compose path) opts out so the demo stays runnable for the click-to-try experience.

**Disable demo projects.** Self-hosters who never want per-org demos can set `MERGECREW_SEED_DEMO_PROJECT=0`; the create-org option and the **Add demo project** button then have no effect. The flag only affects per-org demos — the global compose seed always seeds `demo-saas` on the `demo` org.

## Where to go next

- Connect a real GitHub repo (requires a GitHub App; see [`docs/03-infrastructure/01-overview.md`](03-infrastructure/01-overview.md))
- Read the **multi-agent cookbook**: [`docs/03-infrastructure/18-multi-agent.md`](03-infrastructure/18-multi-agent.md) — how to pick `fast`/`careful`/`custom`, how to write a custom graph, how to debug a stuck reviewer loop.
- Enable **nightly evals** so regressions get caught automatically: Settings → Nightly evals → Toggle on. See [`docs/03-infrastructure/15-evals.md`](03-infrastructure/15-evals.md).
- Check the **spend limits** before plugging in a real API key. Every org starts with a $100 monthly spend limit (Settings → Monthly spend limit), and new projects cap each run at $10 in their lifecycle. See [`docs/03-infrastructure/08-monthly-spend-cap.md`](03-infrastructure/08-monthly-spend-cap.md).
- Read the **operator runbook** before you trust the system unsupervised: [`docs/03-infrastructure/05-operator-runbook.md`](03-infrastructure/05-operator-runbook.md).

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `docker compose up` hangs on `mergecrew-ollama-pull` for >10min | Slow connection, or Ollama can't reach the model registry | `docker compose logs ollama-pull`. If it's stuck, drop `--profile with-ollama` and use Anthropic/OpenAI instead. |
| Today page is empty on first load (no setup card, no demo project) | Seed didn't finish before web started | `docker compose logs seed` — should end with the `pre-baked sample run …` line. If not, `docker compose restart seed api web`. |
| Coachmark tour doesn't auto-start | Local storage already has the completion key, or the page isn't a demo project | Click **Replay tour** in the read-only banner, or clear `localStorage` for the origin. Tour is gated on `project.demo === true`. |
| Run stuck on Reviewer with `REVIEW_CHANGES_REQUESTED` looping | LLM reviewer is over-eager on style; coder retries don't address it | Wait — the loop caps at 3 rounds (default). After `REVIEW_LOOP_EXHAUSTED` fires, the changeset surfaces unchanged. To raise the cap: set `REVIEW_LOOP_CAP=5` in `.env` and restart. To soften it: edit the reviewer's prompt in the project lifecycle YAML. |
| Run jumps straight to a `coder` second-round before the first finishes | Stale agent_step rows from a prior crashed run | `docker compose logs orchestrator` — look for `careful loop exhausted` or `out_of_scope_edit`. Restart with `docker compose restart orchestrator runner`. |
| Web returns 500 on first load | Migrations didn't finish before web started | `docker compose logs migrate` — should end with `Done`. If not, `docker compose restart api web` after migrate completes. |
| Project / lifecycle pages 404 on a slug that should exist | Demo project was renamed `acme` → `demo-saas` (#437) in a prior release | Update bookmarks. Stale `/projects/acme` links return a real 404 (#435) instead of a 500. |
| `Run now` button does nothing or 403s | Demo project in production mode (`MERGECREW_DEMO_MODE` unset) — read-only enforcement (#438) | Expected. Set up your own project from the wizard to trigger real runs. |
| Agent steps fail with "no LLM profile configured" | Provider key not pasted or profile not set as default | Settings → LLM profiles. Make sure the default profile's preference order has at least one provider+model entry. |
| `localhost:3000` shows `ECONNREFUSED` | Web container booted but api didn't | `docker compose ps`. If `mergecrew-api` is in `restarting`, check its logs — usually a missing migration or env var. |
| Bucket-not-found errors from the transcript store | MinIO bucket didn't get created | `docker compose logs minio-init` — should end with `bucket ready`. Restart with `docker compose restart minio-init`. |

For deeper issues, see the [self-host runbook](03-infrastructure/16-self-host-runbook.md).

## Runners: built-in or your own

Agent steps run on a **runner**. Each org picks one on **Settings → Runner profile**:

- **Built-in runner**: the deployment's own Docker host. Only orgs the deployment trusts can use it. On this compose stack the seeded `demo` org is trusted out of the box. This trial stack runs build commands directly in the runner container (`RUNNER_SANDBOX=process`), which is fine on your own machine; a production deployment runs each step in its own sandbox container ([runner isolation](02-architecture/13-runner-isolation.md)).
- **Your own runner (self-hosted)**: the org runs the [`ghcr.io/mergecrew/runner-agent`](03-infrastructure/34-runner-agent.md) container on its own machine; jobs are pulled over HTTPS. This is how every new org on a hosted Mergecrew runs.
- **AWS Fargate in your account**: the org's [own AWS account](03-infrastructure/35-runner-fargate-byo.md) via STS role assumption; no AWS keys leave the account.
- **GitHub Actions in your repo**: steps run as [workflow runs](03-infrastructure/36-runner-github-actions.md) in a repo the org owns.

**Orgs you create in the UI start with no runner.** Trust is keyed on the org's id, not its slug, so a new org (including your own first org) can't use the built-in runner until the deployment lists its id. Add it to `.env`, keeping the default owner (the demo org) as is, and recreate the stack with `docker compose up -d`:

```sh
# .env — organizations.id of each org that may use the built-in runner
MERGECREW_TRUSTED_ORG_IDS=<org uuid>,<another org uuid>
```

Then pick **Built-in runner** on that org's **Settings → Runner profile**. [16-self-host-runbook.md § Trust an org for the instance-builtin runner profile](03-infrastructure/16-self-host-runbook.md#trusted-orgs) shows how to look the id up. Without that, connect your own runner as above; the setup wizard's runner step stays pending until one checks in.
