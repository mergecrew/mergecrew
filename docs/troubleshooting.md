# Troubleshooting

This page lists common problems with runs, runners and a self-hosted stack, each with the likely cause and the fix. If your symptom isn't here, start with [Where to look first](#where-to-look-first).

## Where to look first

- **The project overview.** Its Status tile and the "Runs can't start yet" card list anything blocking runs.
- **The run page.** Failed steps show a reason; known failures link back to this page.
- **Service logs:** `docker compose -f docker-compose.prod.yml logs --since 10m --tail=200 <service>` for `api`, `orchestrator`, `runner`, `worker-cron` or `web`.
- **Health:** `docker compose -f docker-compose.prod.yml ps` shows each service's healthcheck. Details and metrics: [Self-hosting § Observability](self-hosting.md#observability).
- **Database tables:** `daily_runs` and `agent_steps` (status, failure reason, heartbeat), `event_log` (the run timeline), `llm_invocations` (every model call), `audit_logs` (admin actions).

## Runs and steps

### Run now refused, or scheduled runs skipped

<a id="run-not-ready"></a>

**Symptom.** **Run now** is disabled or returns `409 RUN_NOT_READY`; a schedule fires but no run appears; the Status tile says "Runs can't start yet".

**Cause.** The readiness check found a blocker. Run now, the scheduler and the Status tile use the same check, so they agree. `GET /v1/orgs/:slug/readiness` returns the full list.

| Code                                                                             | Fix                                                                                                                             |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `runner_profile_missing`, `runner_not_trusted`                                   | Pick a runner profile ([Runners](runners.md#runner-profiles)), or trust the org ([Self-hosting](self-hosting.md#trusted-orgs)). |
| `runner_not_checked_in`                                                          | Start the org's runner and wait for `agent online` ([below](#bring-your-own-runner-wont-come-online)).                          |
| `runner_offline`                                                                 | No runner has checked in for 15 minutes. Start it again ([below](#bring-your-own-runner-wont-come-online)).                     |
| `llm_provider_missing`, `llm_provider_unusable`, `llm_no_routable_model`         | Add or fix an LLM provider, and make sure the LLM profile lists one of its models ([LLM providers](llm-providers.md)).          |
| `spend_limit_reached`                                                            | Raise or turn off the monthly spend limit, or wait for the 1st of the month (UTC).                                              |
| `repo_not_connected`, `repo_disabled`, `dev_target_missing`, `lifecycle_missing` | Finish the project's setup checklist ([Connect a repo](connect-repo.md)).                                                       |
| `runs_paused_org`, `runs_paused_project`                                         | Resume runs.                                                                                                                    |

**Fix.** Fix the first blocker and retry. Nothing needs a restart.

### Step stuck running

<a id="step-stuck-running"></a>

**Symptom.** A step stays `running` far longer than it should, or fails with reason `runner_dead`.

**Cause.** The runner that took the step stopped sending heartbeats: it was killed (often out of memory), restarted mid-step, or lost the database. The orchestrator notices after `ORCHESTRATOR_HEARTBEAT_STALE_AFTER_MS` (default 90 s) and dispatches the step again, waiting longer before each attempt. After `ORCHESTRATOR_HEARTBEAT_MAX_ATTEMPTS` (default 3) it fails the step with `runner_dead`.

**Fix.**

1. Look for `sweeper: re-dispatched stale step` in the orchestrator logs to see where it is. If the first runner was only slow, it logs `step dispatched again; this runner stops writing to it` and steps aside.
2. For `runner_dead`, find out why the runner died. `docker compose ... ps` and `docker inspect mergecrew-runner --format '{{.State.OOMKilled}}'` show restarts and memory kills. Raise `RUNNER_MEM_LIMIT` (default `1g`) if needed, then retry the run.

### Run stopped by a budget

<a id="budget-exhausted"></a>

**Symptom.** A run stops with `org_spend_limit_reached`, `run_budget_exhausted`, `org_daily_budget_exhausted` or a step budget exhausted; or a scheduled run is cancelled with `org_spend_limit_reached`.

**Cause.** One of these limits was reached:

- the organization's **monthly spend limit** (on by default, $100 a month), checked before every model call;
- the **per-run cap** (`budgetProfiles.<name>.run.usd` in `mergecrew.yaml`; new projects default to $10, and the Run now dialog can lower it);
- the organization's **daily LLM budget**, if set, checked when a step starts;
- an agent's **step budget** (`agents.<ref>.budget`).

**Fix.** Read the failed event's reason to see which one, then raise it: **Settings → Monthly spend limit** or **Daily LLM budget** for the organization, or the budget in `mergecrew.yaml` for the run or agent. Otherwise wait: the daily budget resets at midnight UTC, the monthly limit on the 1st (UTC). See [Guardrails](guardrails.md).

### Agent blocked on a sensitive path

<a id="gated-reject"></a>

**Symptom.** A step ends with `gated_reject` and a reason like `sensitive_path`; the run page shows a policy decision against a file write.

**Cause.** The agent tried to write a path that a rule protects: a built-in rule (env files, keys and credentials are never writable; CI, containers, infrastructure, migrations, auth and billing need a human), the project's `human_gates.sensitive_path_patterns`, or the agent's own `do_not_touch` list. Paths are normalised first, so `docs/../.env` counts as `.env`.

**Fix.** If a human should make this change, make it yourself. If your project's patterns are too broad, edit `human_gates.sensitive_path_patterns` or the agent's `do_not_touch` in `mergecrew.yaml`; the next run uses them. Built-in rules can't be relaxed. See [Guardrails](guardrails.md).

### Deploy timed out

<a id="deploy-timeout"></a>

**Symptom.** The onboarding smoke test or a run's deploy reports `timeout`, though the deploy may have finished on the provider's side.

**Cause.** Mergecrew stopped waiting. The smoke test waits 5 minutes (`SMOKE_TEST_TIMEOUT_MS` on the API). Each deploy adapter has its own polling limit during runs.

**Fix.** Check the provider's deploy logs first: a deploy that runs for half an hour is usually crash-looping, not slow. If it's genuinely slow, raise `SMOKE_TEST_TIMEOUT_MS` for the smoke test, or the step's `timeoutMs` on the agent in `mergecrew.yaml` for runs.

### GitHub App can't clone the repo

<a id="vcs-clone-failed"></a>

**Symptom.** The smoke test or the first step fails on the clone with `404 Not Found`, `401 Bad credentials`, `403 Resource not accessible by integration` or `Repository not found`.

**Cause.** Usually the GitHub App was uninstalled or suspended, lost access to this repo, or the repo was renamed or moved. Very large repos can also hit GitHub's limits (Mergecrew clones with `--depth 50`).

**Fix.** Check the App is still installed on the account and has this repo selected. After a rename, reconnect the repo from the project settings. See [Connect a repo](connect-repo.md).

### Tracker tools fail, or Test connection fails

<a id="tracker-unavailable"></a>

**Symptom.** Agents' `tracker.*` calls fail with "Linear isn't supported as an issue tracker yet", or **Test connection** under Project settings → Issue tracker fails.

**Cause.** The project saved Linear before it was withdrawn: runs don't use it, and settings no longer saves it. For GitHub Issues, Test connection uses the stored token, or else the GitHub App installation of the connected repository; it fails when neither is available or the tracker names a different repository.

**Fix.** Save GitHub Issues under Project settings → Issue tracker. A Linear API key stored earlier is removed when you switch without entering a new token, and the GitHub App is used instead.

### Reviewer verdict doesn't reach GitHub

<a id="reviewer-verdict-missing"></a>

**Symptom.** The run page shows the reviewer's verdict, but the pull request on GitHub has no review, or stays a draft after an `approve`.

**Cause.** Mergecrew opens pull requests as drafts, then posts the review and, on `approve`, marks the PR ready. Both calls are best effort: a failure is logged and the run continues. Common causes: the App lacks **Pull requests: read & write**; the PR was closed in between (`422`).

**Fix.** Search the runner logs for `postReview` or `markReadyForReview`. For a permission error, update the App's permissions and accept the change on the installation; the next run works. The Mergecrew run page is the record either way.

### Setup wizard can't connect a repo

<a id="wizard-repo-step"></a>

- **No Install GitHub App button.** This deployment has no GitHub App of its own, and Mergecrew won't send you to another deployment's App. The repo step lists the variables still missing on the API; set them ([Connect a repo](connect-repo.md#register-the-github-app)) and restart the API.
- **A banner says the install didn't finish.** The code at the end of the banner is in the table in [Connect a repo](connect-repo.md#if-the-install-doesnt-finish).
- **The trial stack (`docker-compose.full.yml`) can't finish the repo step.** It has demo mode on and no GitHub App, so there's nothing to install and a repo typed in by hand is refused. For real work, see [Getting started](getting-started.md#pick-a-stack-for-real-work).
- **Signed out on the way.** Sign in again; you're sent back to the install.

### "Resource not accessible by integration"

The GitHub App is installed but is missing a permission. Compare its permissions with the list in [Connect a repo](connect-repo.md), save, then accept the updated permissions on the installation (GitHub asks the account owner to review the request). Retry the run.

## Runners

### Bring-your-own runner won't come online

- **Setup wizard's runner step stays pending.** It completes once a runner checks in with a valid token. Check the container is running (`docker ps`) and its logs show `agent online`.
- **"Runner offline since …".** A runner checks in at least every 30 seconds while idle, and after each sandbox command while it works. Once none has checked in for 15 minutes, runs don't start and the wizard's runner step goes back to pending. Start the container again (`docker start`, or your Compose or systemd unit); it's online as soon as it polls.
- **Runner shows offline.** Look in its logs for DNS, connection or TLS errors reaching `--api-url`. That URL must reach the API's `/v1/` routes; check a proxy isn't cutting the 30-second long-poll (allow 35 s or more).
- **`401` in the runner logs, container exits with code 4.** The token was revoked or mistyped. Issue a new one on **Settings → Agent tokens** and start a new container with it.
- **`setup error:` in the logs, container exits with code 2.** The line says what's missing and the fix: the Docker socket mount, `--group-add` with the socket's group, or the workspace directory mounted from the host at the same path. See [Connect a runner](runners.md#connect-a-runner).
- **Steps fail with an empty checkout or `workspacePath does not exist`.** The runner's workspace directory isn't the same path on the host and in the container. Mount it as `-v /var/lib/mergecrew-runner:/var/lib/mergecrew-runner`.
- **`pull access denied` for the image.** Pull `ghcr.io/mergecrew/runner-agent`, not `mergecrew/runner-agent` from Docker Hub; `docker logout ghcr.io` clears stale credentials.
- **`exec format error`.** The host is 32-bit. Use a 64-bit OS.
- **Online, but runs don't start.** Check the project's Status tile for other blockers ([above](#run-not-ready)).

### GitHub Actions or Fargate profile won't save or start

| Message                                                | Fix                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `PAT rejected by GitHub (401)`                         | The token expired or lacks scopes. Create one with `repo` and `workflow`.                         |
| `repo not found or PAT lacks access`                   | Check `owner/repo`, and that the token's owner can see the repo.                                  |
| `workflow_dispatch returned 422` (runner logs)         | The workflow doesn't declare the three inputs ([Runners](runners.md#github-actions-runner)).      |
| Workflow runs, step never starts                       | Check the workflow's log: the agent couldn't pull its image or reach `--api-url`.                 |
| `the fargate_byo runner is not available for this org` | Only organizations the deployment has enabled can use it.                                         |
| AssumeRole fails (`not authorized`, external ID)       | The trust policy must name the deployment's account and your external ID.                         |
| `RunTask` fails                                        | Check the subnets, the task definition's container name (`runner-agent`), and your Fargate quota. |

### Built-in runner steps fail at once: step credentials

<a id="step-credentials"></a>

**Symptom.** Steps on the built-in runner fail immediately, mentioning the step credential, `STEP_CREDENTIALS_UNCONFIGURED`, `STEP_NOT_ACTIVE` or a step queued "without a credential".

**Fix.** Run `./scripts/check-prod-env.sh`: `MERGECREW_STEP_CREDENTIAL_KEY` must be set, at least 32 characters, and the same for the API and orchestrator (they read the same `.env`). After changing it, recreate both. Steps queued before an upgrade carry no credential; retry those runs. Also check the API is healthy, since the runner fetches each step's secrets from it.

### Runner refuses to start: unsandboxed mode

**Symptom.** The runner exits with `RUNNER_SANDBOX=process ... is refused when NODE_ENV=production`, or the preflight fails with the same message.

**Fix.** Remove `RUNNER_SANDBOX=process` from `.env`; the default is the `docker` sandbox. Process mode runs build commands inside the runner with no isolation and is for local development only. The slim runner image (`RUNNER_IMAGE_VARIANT=slim`) refuses process mode too.

### Builds fail inside the sandbox

- **`EACCES` on writes.** The sandbox user doesn't own the workspace. With `docker-compose.prod.yml`, `prepare-volumes` fixes ownership on every start; check it exited `0`. Custom images must work for any uid ([Runners § Use your own image](runners.md#use-your-own-image)).
- **Image not from an allowed registry.** Add its registry or prefix to `RUNNER_SANDBOX_IMAGE_REGISTRIES`.
- **`could not resolve host` or no network.** Sandboxes have no network unless the project lists hosts in `runner.egress.allow` and the operator set up the egress network ([Runners § Network egress](runners.md#network-egress)).
- **Sandbox stopped mid-build.** The workspace passed `RUNNER_SANDBOX_MAX_DISK`, or the host's free disk fell below `RUNNER_WORK_MIN_FREE_DISK`. The step's failure reason says which.

## The stack

### Migrations fail on deploy

<a id="prisma-migrate-failed"></a>

**Symptom.** `deploy.sh` stops at the migrate step. See its logs with `docker compose -f docker-compose.prod.yml --profile migrate logs migrate`.

- **Can't reach the database.** The URLs in `.env` must use `host.docker.internal`, not `localhost`, and `pg_hba.conf` must allow the Docker bridge ([Self-hosting](self-hosting.md#3-create-the-database-roles)).
- **`P1010` (access denied), `permission denied for schema public`, `must be owner of table`.** Migrations aren't running as `mergecrew_migrator`, or a table has another owner. Check `DATABASE_MIGRATE_URL`, re-run `infra/sql/native-bootstrap.sql` as the superuser (it's idempotent), and fix ownership with `ALTER TABLE ... OWNER TO mergecrew_migrator`.
- **`P3009` (a failed migration).** Find the row in `_prisma_migrations` with no `finished_at`, fix the cause, then run `prisma migrate resolve --applied <name>` from the migrate image.

### Errors about missing tables or columns

**Symptom.** A service logs `relation "…" does not exist` or `column "…" does not exist`; the web app returns 500.

**Fix.** The code is newer than the schema: migrations didn't run. Run `./scripts/deploy.sh` (or `docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate`), then restart the failing service. In local development, `pnpm db:migrate`.

### Services crash with `DATABASE_SYSTEM_URL is required in production`

Create the `mergecrew_system` role with `infra/sql/native-bootstrap.sql`, set its password, allow it in `pg_hba.conf`, and add `DATABASE_SYSTEM_URL` to `.env`. Services never fall back to the migrator role.

### Stored credentials can't be decrypted

**Symptom.** After a deploy, LLM providers and other saved secrets stop working, with decryption errors (a bad auth tag or an invalid key) in the logs.

**Fix.** `KMS_MASTER_KEY` changed. Put the old value back and everything decrypts again. If the old key is lost, every stored credential has to be re-entered through the UI (or restore a database backup together with its key). See [Self-hosting § Back up and restore](self-hosting.md#back-up-and-restore).

### Queue depth keeps growing

<a id="queue-depth-growing"></a>

**Symptom.** `mergecrew_queue_depth{state="waiting"}` keeps climbing; runs sit in `queued`.

**Cause and fix:**

- **The orchestrator is stuck.** `mergecrew_orchestrator_tick_age_seconds` keeps rising. Restart it; it picks up from the database.
- **Redis is full.** Logs show `OOM command not allowed`. Raise `REDIS_MAXMEMORY` and `REDIS_MEM_LIMIT` (keep the second above the first) in `.env` and recreate Redis. Keep `noeviction`: an evicting policy silently drops queued jobs.
- **Not enough runner slots.** Raise `RUNNER_CONCURRENCY`, making sure the host has room for that many sandboxes at the CPU and memory ceilings.
- **A job keeps failing.** Inspect the queue's failed jobs: `docker exec -e REDISCLI_AUTH="$REDIS_PASSWORD" mergecrew-redis redis-cli ZRANGE bull:runner.step.instance:failed 0 -1`. Don't `FLUSHALL` a production Redis; it drops every queue and schedule.

### Out of memory

`docker stats` shows a container near its limit, or it restarts every few minutes. Raise that service's `*_MEM_LIMIT` in `.env` (the runner's is `RUNNER_MEM_LIMIT`, default `1g`). Sandbox containers aren't counted against the runner's limit: on a small host, lower `RUNNER_CONCURRENCY` or `RUNNER_SANDBOX_MAX_MEMORY` instead.

### Restart a service without losing work

`docker compose -f docker-compose.prod.yml stop --timeout 60 runner`, then `start runner`. The runner finishes active steps before it exits; anything cut off is dispatched again by the orchestrator within about 90 seconds.

### Ollama steps fail with no response

The model isn't pulled (`ollama list`, then `ollama pull qwen3:4b`), is still loading after a restart (the first request can take a minute), or the host is short of memory. Raise the agent's `timeoutMs`, or pick a smaller tool-capable model in the LLM profile ([LLM providers](llm-providers.md)). A Mergecrew in Docker that talks to Ollama on a private address needs `MERGECREW_ALLOW_PRIVATE_EGRESS=1` or `MERGECREW_PRIVATE_EGRESS_ALLOW_HOSTS`.

### Email isn't sent

Set `SMTP_URL` or `RESEND_API_KEY`, plus `MERGECREW_EMAIL_FROM` (a verified domain for Resend). With neither set, sign-in links and digests aren't emailed. Look in the API logs for the send error: Resend problems show as `403`, SMTP problems as timeouts or `auth failed`.

## Local development

- **Web says "create your first organization".** The seed didn't run, or ran against another database: `pnpm db:seed`.
- **Prisma complains about `DATABASE_MIGRATE_URL`.** Run migrations with `pnpm db:migrate`, which loads `.env`.
- **Port 5432 or 6379 already in use.** Another Postgres or Redis is running. Stop it, or change the ports in `docker-compose.yml`.
- **`pnpm bootstrap` fails.** Check Postgres is up (`psql "$DATABASE_URL" -c 'select 1'`). On Alpine hosts install `openssl` for Prisma.

More on the local setup: [Development](development.md).
