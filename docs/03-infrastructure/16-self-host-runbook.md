# Self-host operator runbook

What to do when the *infrastructure* underneath a self-hosted Mergecrew breaks. For *application*-level failure modes (stuck step, budget exhaustion, eventlog backlog, etc.) see the [operator runbook](05-operator-runbook.md). This page is the one to read at 2am when the symptom is "the stack itself isn't running."

Each entry is symptom → likely cause → recovery → source of truth. If a symptom isn't here, start with the **Where to look first** section at the end.

## Symptoms → page

| Symptom                                                           | Where                                                                   |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `pnpm bootstrap` fails on a fresh install                         | [Bootstrap fails](#bootstrap-fails)                                     |
| Web returns 500 right after `docker compose up`                   | [Migrate didn't finish before app started](#migrate-race)               |
| `evals_last_ran_at column does not exist` in worker-cron logs     | [Migration drift](#migration-drift)                                     |
| Provider credential decrypt errors after a deploy                 | [KMS_MASTER_KEY mismatch](#kms-mismatch)                                |
| `Run now` hangs; runner logs show OOM                             | [Redis or runner OOM](#oom)                                             |
| Ollama path: agent steps fail "no LLM response"                   | [Ollama timeout / model not loaded](#ollama)                            |
| GitHub App auth fails: "Resource not accessible by integration"   | [GitHub App scopes too narrow](#github-scopes)                          |
| Need to rotate `KMS_MASTER_KEY`                                   | [Rotate KMS](#rotate-kms)                                               |
| Need to backup the DB                                             | [Backup + restore Postgres](#backup-postgres)                           |
| Upgrade a host-installed Postgres 16 to 18                        | [Upgrade Postgres](#upgrade-postgres)                                   |
| Migrating from Ollama to Anthropic mid-project                    | [Switch LLM provider](#switch-llm)                                      |
| Configure outbound email (digests, magic-link)                    | [Configure outbound email](#configure-email)                            |
| Worker stuck, want to restart safely                              | [Restart a worker without losing in-flight runs](#safe-restart)         |
| Switch the runner to the docker sandbox driver                    | [Enable RUNNER_SANDBOX=docker](#runner-sandbox-docker)                  |
| Stand up a fresh deployment on a single Ubuntu host               | [Deploy to an Ubuntu host](#deploy-ubuntu)                              |
| Understand the Docker API proxy and what it enforces              | [Docker socket security](37-runner-docker-sock-security.md)             |
| Built-in runner steps fail at once mentioning the step credential | [Step credentials](#step-credentials)                                   |
| Upgrade an older install to the hardened compose file             | [Upgrade to the hardened compose file](#upgrade-hardened-compose)       |
| Run now refused with `RUN_NOT_READY`, or schedules skipped        | [Operator runbook: run not ready](05-operator-runbook.md#run-not-ready) |

---

## Failure modes

### Bootstrap fails
<a id="bootstrap-fails"></a>

**Symptom.** `pnpm bootstrap` exits non-zero before reaching the "Bootstrap complete" line.

**Likely cause.** Common, in order of frequency:
1. `DATABASE_URL` not reachable. Postgres isn't running yet, or the host/port in `.env` is wrong.
2. `prisma generate` failed because `@prisma/client` engines couldn't unpack — usually a libssl mismatch on a non-Debian base image.
3. `.env` exists with a placeholder `KMS_MASTER_KEY` (e.g. `change-me-in-prod`). The Prisma seed step that pre-encrypts the demo provider's credential will fail at AES-GCM init.

**Recovery.**
1. Verify Postgres: `psql "$DATABASE_URL" -c 'select 1'`. If it errors with "connection refused," start Postgres first (`docker compose up -d postgres` or your own start command).
2. If `prisma generate` fails: `pnpm --filter @mergecrew/db generate` independently and inspect the error. On Alpine-based hosts, install `openssl` first (`apk add openssl ca-certificates`).
3. If KMS init complains about key shape, delete the placeholder and re-run bootstrap — the script regenerates a valid `base64:<32-bytes>` value when the key is missing.

**Source.** `scripts/bootstrap.ts` (#316).

---

### Migrate didn't finish before app started
<a id="migrate-race"></a>

**Symptom.** Web container returns 500 on first load. API logs show `relation "X" does not exist` or `column "Y" does not exist`.

**Likely cause.** The `migrate` one-shot in `docker-compose.full.yml` exits before its dependent services start — but if you bypassed compose (e.g. ran `docker run` directly on api) or used a helm chart without an init container, app services start against an unmigrated DB.

**Recovery.**
1. Compose path: `docker compose -f docker-compose.full.yml logs migrate`. The last line should be `migrate deploy complete`. If not, fix the underlying migrate failure (usually `DATABASE_MIGRATE_URL` wrong or the migrator role missing).
2. After migrate finishes, `docker compose restart api web orchestrator runner worker-cron`.
3. Helm path: add an `initContainer` to the api Deployment that runs `prisma migrate deploy`. The chart at `infra/helm/mergecrew/` (#319) does NOT do this yet — it's on the operator. Track [#xxx](https://github.com/mergecrew/mergecrew/issues) for chart-side migrate-init.

**Source.** `docker-compose.full.yml`, `packages/db/prisma/migrations/`.

---

### Migration drift
<a id="migration-drift"></a>

**Symptom.** A service (often worker-cron) crashes with `The column X does not exist in the current database` or `relation "Y" does not exist`. App code was updated to a newer schema but the DB never had the migration applied.

**Likely cause.** You pulled new code and restarted the apps without re-running migrations. Common after upgrading mergecrew between minor versions or after a feature-flag enablement that adds a column.

**Recovery.**
1. List unapplied migrations: `pnpm --filter @mergecrew/db exec prisma migrate status`. It'll print "Database schema is out of sync" with the names of the unapplied entries.
2. Apply: `pnpm --filter @mergecrew/db migrate` (= `prisma migrate deploy`). Safe to run multiple times — applied migrations are skipped.
3. Restart the failing service.

**Prevention.** In production, run `prisma migrate deploy` as a deploy-pipeline step *before* rolling new app images. In helm, an `initContainer` on the api Deployment is the simplest pattern.

**Source.** `packages/db/prisma/migrations/`.

---

### KMS_MASTER_KEY mismatch
<a id="kms-mismatch"></a>

**Symptom.** All decryption fails after a redeploy: provider credentials, secrets, anything stored as ciphertext. Logs show `AES-GCM: decrypt failed: bad auth tag` or `decryptDevOnly: invalid base64 key`.

**Likely cause.** `KMS_MASTER_KEY` changed between deploys. AES-GCM ciphertext written under key A cannot be read under key B. There's no recovery without either restoring the old key or re-encrypting every ciphertext column.

**Recovery.**
1. **If you still have the old key** (e.g. it's in another env file, a previous Secret revision in k8s): roll back the `KMS_MASTER_KEY` env to the old value. Everything decrypts again. Then plan a proper rotation (see [Rotate KMS](#rotate-kms)).
2. **If the old key is genuinely gone**: every stored credential is dead. You'll need to:
   - Restore the DB from backup if one exists from before the rotation.
   - Re-add every LLM provider credential, GitHub App private key, OAuth secret, etc. through the UI.
   - Audit the audit log to confirm no encrypted-only data is silently lost.

**Prevention.** Treat `KMS_MASTER_KEY` like a primary database password. Store it in a real secret manager, not in `.env` files that get rotated out of band.

**Source.** `packages/db/src/encryption.ts`. In production the api, orchestrator and worker-cron decrypt; the runner receives decrypted step secrets from the api and has no `KMS_MASTER_KEY`. A runner that does have the key (local development, the trial stack) decrypts itself in `apps/runner/src/step.ts` (`decryptDevOnly`).

---

### Redis or runner OOM
<a id="oom"></a>

**Symptom.** Runs queue but never start, or steps go `running` and never complete. `docker stats` shows redis or runner at >95% of its limit. Container restarts every few minutes.

**Likely cause.** The runner's resource limit is too tight for the agent workload, or Redis is filling with stuck/orphaned BullMQ keys.

**Recovery.**
1. Compose: bump `RUNNER_MEM_LIMIT` in `.env` (default 1g) or remove the limit entirely while diagnosing. Restart.
2. Kubernetes: bump `resources.limits.memory` in `infra/helm/mergecrew/values.yaml` for the runner.
3. Redis: `redis-cli info memory`. If `used_memory_peak` is near `maxmemory`, raise `REDIS_MAXMEMORY` (default `256mb`) and `REDIS_MEM_LIMIT` (default `512m`, keep it above maxmemory) in `.env`. `docker-compose.prod.yml` runs Redis with `maxmemory-policy noeviction`, which BullMQ requires; don't switch to an evicting policy, it drops queued jobs.
4. Sandboxes: with `RUNNER_SANDBOX=docker` each step's sandbox container runs outside the runner's cgroup, so `RUNNER_MEM_LIMIT` doesn't bound it. A project's `runner.resources` is clamped to `RUNNER_SANDBOX_MAX_CPU` (default `2`) and `RUNNER_SANDBOX_MAX_MEMORY` (default `2Gi`); worst case on the host is `RUNNER_CONCURRENCY` × those ceilings. Lower either the ceilings or the concurrency on a small host.
5. If you find stuck BullMQ keys, the safe move is to drain affected queues from the UI rather than `FLUSHALL` — see the [BullMQ cleanup recipe](#bullmq-cleanup).

**Source.** `infra/helm/mergecrew/values.yaml`, `docker-compose.prod.yml`.

---

### Ollama timeout / model not loaded
<a id="ollama"></a>

**Symptom.** Agent steps fail with `no response from LLM` or hang for the agent's configured timeout. `docker compose logs ollama` shows `model not loaded` or `request timeout`.

**Likely cause.** Common, in order:
1. Model not pulled. The `with-ollama` compose profile (#315) runs `ollama-pull` once; if it failed silently the model is missing.
2. First request after restart — Ollama lazy-loads weights into RAM. The first inference can take 30-90s.
3. Host doesn't have enough RAM. `qwen3:4b` needs ~4GB; if the OS swaps, requests time out.

**Recovery.**

1. `docker compose exec ollama ollama list` — confirms the model is present. If not, `docker compose run --rm ollama-pull` or manually `docker compose exec ollama ollama pull qwen3:4b`.
2. Bump the agent's `timeoutMs` in `mergecrew.yaml` if the model is slow on your hardware.
3. Switch to a smaller model: edit the LLM profile's preference order in **Settings → LLM profiles** to use a smaller tool-capable model (for example `qwen3:1.7b`). Planner, coder and reviewer steps need tool use, so pick a model the catalog marks as tool-capable.

**Source.** `packages/llm/src/models.ts` (Ollama client), `docker-compose.full.yml` (profile config).

---

### GitHub App scopes too narrow
<a id="github-scopes"></a>

**Symptom.** Agent steps that touch GitHub fail with `Resource not accessible by integration`. PR opening or branch creation aborts. Inbox shows changesets stuck at `pending_pr_create`.

**Likely cause.** Your GitHub App is installed on the target repo but doesn't have the permissions mergecrew needs.

> First time setting up the App? Walk through [GitHub App setup](20-github-app-setup.md) — the Setup URL, webhook, and permissions are documented end-to-end there. If after install the user gets stuck on `github.com/.../settings/installations/<id>`, the App is missing its Setup URL.

**Required permissions** (set under your GitHub App settings → Permissions → Repository permissions):

| Permission | Access level |
|---|---|
| Actions | Read & write (for GitHub Actions deploy adapter) |
| Administration | Read-only (for branch protection introspection) |
| Checks | Read & write |
| Contents | Read & write |
| Issues | Read & write |
| Metadata | Read-only (always required) |
| Pull requests | Read & write |
| Workflows | Read & write |

**Recovery.**
1. Update the App permissions in github.com/settings/apps.
2. The change requires the installation to be re-authorized: in the org's installation settings, click "Review request" and accept the new scopes.
3. Retry the failing step from the UI.

**Source.** `apps/runner/src/step.ts` for the GitHub call sites; `packages/adapters-vcs/src/github.ts` for the App auth flow.

### Enable RUNNER_SANDBOX=docker
<a id="runner-sandbox-docker"></a>

> **Tenancy note.** `RUNNER_SANDBOX` now configures the **instance-builtin** runner profile only. It applies to orgs whose **UUID** is listed in `MERGECREW_TRUSTED_ORG_IDS` (or the implicit `MERGECREW_OWNER_ORG_ID`); other orgs default to the `none` profile and must bring their own runner. See [ADR-0006](../adrs/0006-trusted-org-gating.md) and [ADR-0008](../adrs/0008-default-profile-none.md).

**Default.** `RUNNER_SANDBOX` defaults to `docker`: each step runs in its own container. The `process` driver runs build steps inside the supervisor itself, with no filesystem, network or resource isolation. It is for local development only (it is what `docker-compose.full.yml` uses for the local trial stack).

**Symptom.** The supervisor exits at startup with `RUNNER_SANDBOX=process ... is refused when NODE_ENV=production`, or `scripts/check-prod-env.sh` fails with the same message. Or, outside production, the startup log shows the `UNSANDBOXED RUNNER MODE` banner.

**Cause.** `RUNNER_SANDBOX=process` is set. A production runner refuses it unless `MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1` is set too. Only use that opt-in on a dedicated, single-tenant host that runs nothing you don't fully trust.

**Recovery — running the docker driver.**

If you're starting from a fresh box rather than retrofitting an existing deploy, follow the [Deploy to an Ubuntu host](#deploy-ubuntu) recipe instead — it covers the same ground end-to-end including the trusted-org gate and the host-side workspace dir.

1. **Confirm the supervisor can reach the Docker API.** `docker-compose.prod.yml` runs two Docker API proxies (`docker-policy`, which checks sandbox creates and image pulls, in front of `docker-proxy`, which holds the socket) and points the runner at the first with `DOCKER_HOST`; the runner never mounts `/var/run/docker.sock`. Set `DOCKER_GID` in `.env` to the socket's group (`stat -c %g /var/run/docker.sock`). See [Docker socket security](37-runner-docker-sock-security.md). If you're running the supervisor as a host process (not in compose), point `DOCKER_HOST` at a similar proxy rather than putting the runner user in the docker group.
2. **Workspace and cache dirs.** Compose bind-mounts `/var/mergecrew/work` and `/var/mergecrew/cache` at the same paths inside the runner container so the sandbox `-v` source side is resolvable by the host daemon. The one-shot `prepare-volumes` service sets their ownership to uid 10003 (the runner and its sandboxes) on every `up`; nothing to do by hand.
3. **Set the env.** `RUNNER_SANDBOX` can stay unset (docker is the default); remove any `RUNNER_SANDBOX=process`. Optional settings in `.env`:

   ```sh
   RUNNER_SANDBOX=docker              # explicit; same as unset
   RUNNER_DEFAULT_IMAGE=ghcr.io/mergecrew/runner-node:26
   RUNNER_OCI_RUNTIME=runsc           # gVisor; default 'runc' is fine for most
   RUNNER_DOCKER_BIN=podman           # for rootless/podman setups
   ```

4. **Restart the supervisor.** Startup log now shows `sandbox driver: docker (per-run container isolation enabled)` and the unsandboxed banner is gone. The orphan-sandbox sweeper (#831) also runs once on this restart, removing any `mergecrew-*` containers left behind by the previous process.
5. **Run a smoke step.** The first per-tenant build run pulls the stock image (or the `runner.image` from `mergecrew.yaml`). First-time cold pull adds ~10s; subsequent runs reuse the cached image.
6. **Optional: switch to the slim runner image.** Once builds run in sandbox containers, the runner container no longer needs its compilers and Python. `RUNNER_IMAGE_VARIANT=slim` in `.env` makes `docker-compose.prod.yml` use the `runtime-slim` target (about 1.1 GB smaller). See [Runner supervisor image: full vs slim](22-runner-images.md#runner-supervisor-image-full-vs-slim). The slim runner refuses to start in process mode.

> **Hardening.** Raw Docker socket access is root-equivalent on the host, which is why the runner only gets the restricted API proxy. Read [Docker socket security](37-runner-docker-sock-security.md) for what the proxy and the driver each enforce, and for further options (daemon authorization plugin, rootless docker, gVisor).

**Verification.** Inside the running container during a build step:

```sh
docker exec <container-id> id          # uid=10003 gid=10003 with docker-compose.prod.yml
docker exec <container-id> printenv KMS_MASTER_KEY    # empty: sandboxes start from an env allowlist
docker exec <container-id> ip addr show               # loopback only (--network none) unless the project has an egress allowlist
```

**Process mode (local development).** Set `RUNNER_SANDBOX=process` only on a development machine. Even there, the runner image starts the supervisor with its secrets handed over through a file it deletes at boot (see `infra/docker/runner-entrypoint.sh`), so build steps can't read them from `/proc/<pid>/environ`, and the entrypoint never gives a process-mode runner access to a mounted Docker socket. Everything else the supervisor can reach, a build step can reach too.

**Source.** `apps/runner/src/main.ts` builds the driver via `buildSandboxDriver()` from `RUNNER_SANDBOX`. Factory: `packages/sandbox-driver/src/factory.ts`. RFC: `docs/02-architecture/13-runner-isolation.md` § 7.

---

### Step fails before the agent starts: step credentials

<a id="step-credentials"></a>

**Symptom.** A step on the built-in runner fails right away. The runner log or the step's failure reason mentions the step credential, `STEP_CREDENTIALS_UNCONFIGURED` (503), `STEP_NOT_ACTIVE` (403), or a step queued "without a credential".

**Likely cause.** The runner gets each step's secrets from the API with a credential the orchestrator signed ([ADR-0010](../adrs/0010-step-scoped-credentials.md)). In order of frequency:

1. `MERGECREW_STEP_CREDENTIAL_KEY` is missing on the api or the orchestrator, or differs between them. Both read it from the same `.env`.
2. The step was queued by an older orchestrator, before the upgrade. Such jobs carry no credential.
3. The step was no longer pending or running when the runner asked (it was cancelled, or the sweeper already failed it).
4. The api isn't reachable from the runner at `MERGECREW_INTERNAL_API_URL` (compose sets `http://api:4000`), or isn't healthy yet.

**Recovery.**

1. `./scripts/check-prod-env.sh` reports a missing or short key. Fix `.env`, then recreate api and orchestrator together.
2. For steps queued before an upgrade, retry the run from the UI.
3. `docker compose -f docker-compose.prod.yml ps api` should show `healthy`; the runner waits for it at startup.
4. `docker logs mergecrew-api 2>&1 | grep -E 'runner.credentials_issued|runner.installation_token_issued'` shows each successful issue (counts and names only).

**Source.** `packages/db/src/step-credential.ts` (format and verification), `apps/api/src/modules/runner-credentials/` (the two routes), `apps/runner/src/step-credentials.ts` (the runner client).

---

### Upgrade an existing install to the hardened compose file

<a id="upgrade-hardened-compose"></a>

The service uids, the Docker API proxy, the Redis password and step credentials each need a one-time `.env` change. The ordered checklist is in [VM deploy § Upgrading from an earlier release](19-vm-deploy.md#upgrading-from-an-earlier-release), and the full list of required variables in [§ Required environment](19-vm-deploy.md#required-environment).

---

### Trust an org for the instance-builtin runner profile
<a id="trusted-orgs"></a>

**Symptom.** A new org signs up on the deployment but can't pick `instance-builtin` for its runner profile — the option is greyed out in the UI, and a direct PATCH returns 403.

**Cause.** Per [ADR-0006](../adrs/0006-trusted-org-gating.md), only orgs whose **organization UUID** is listed in `MERGECREW_TRUSTED_ORG_IDS` (plus the implicit `MERGECREW_OWNER_ORG_ID`) may use `instance-builtin` — everyone else must BYO via the runner-agent or the `fargate-byo` profile. Trust is keyed on the immutable id, never the slug: slugs are user-chosen and any org admin can rename one.

**Recovery.**

1. Look up the org id and add it to one of the envs (API **and** orchestrator):

   ```sh
   # select id, slug from organizations where slug = 'acme';
   # Comma-separated for the multi-org case.
   MERGECREW_TRUSTED_ORG_IDS=6f1c…-…,a2b9…-…
   # Single-org installs typically set just the owner org id:
   MERGECREW_OWNER_ORG_ID=6f1c…-…
   ```

2. Restart the API and the orchestrator. At boot the orchestrator downgrades every `instance_builtin` profile of an org that is **not** listed to `none`, and it re-checks trust on every dispatch (an untrusted org's step fails closed with `runner_instance_builtin_untrusted_not_supported`).
3. The org's runner-profile settings page now shows `instance-builtin` as a selectable option — re-select it if the boot-time check downgraded it. Server-side validation gates the PATCH endpoint and run-start on the same env, so a UI bypass attempt returns 403/400.

**Trial stack (`docker-compose.full.yml`).** The seed creates the `demo` org with a fixed id (`DEMO_ORG_ID` in `packages/db/src/demo-org-seed.ts`) and the trial compose file defaults `MERGECREW_OWNER_ORG_ID` to it, so the demo can run on the built-in runner straight after `docker compose up`. The seed only writes `instance_builtin` for the demo org when its id is trusted; otherwise it writes `none` and logs how to trust it. A volume created before this change holds a demo org with a random id — `docker compose down -v` (or set `MERGECREW_OWNER_ORG_ID` to that org's id) to get a runnable demo.

**Migrating from `*_SLUG`.** `MERGECREW_TRUSTED_ORG_SLUGS` and `MERGECREW_OWNER_ORG_SLUG` are no longer read (the orchestrator logs a warning when they are still set). Replace each slug with the matching `organizations.id` as above.

**Verification.** `GET /api/v1/orgs/<slug>/runner-profile` returns `isTrustedForInstanceBuiltin: true` for trusted orgs and `false` otherwise.

**Source.** `packages/domain/src/trusted-orgs.ts` exposes `isTrustedOrgId()`; the orchestrator gate lives in `apps/orchestrator/src/runner-trust.ts`. ADRs: [0006](../adrs/0006-trusted-org-gating.md), [0008](../adrs/0008-default-profile-none.md).

---

### Upgrading from v0 single-queue to V2.af per-profile queues
<a id="runner-queue-migration"></a>

**What changed.** The supervisor's BullMQ queue was renamed from `runner.step` to `runner.step.instance` ([ADR-0005](../adrs/0005-per-profile-queues.md)). The orchestrator now reads each org's `runner_profile.kind` and routes the step to either `runner.step.instance` (for trusted `instance_builtin` orgs) or a per-org agent queue `runner.step.agent.<orgId>` (consumed by the API's long-poll endpoint, lands in #766).

**What this means for v0 operators.** Single-org deployments must add the org **id** to `MERGECREW_TRUSTED_ORG_IDS` or `MERGECREW_OWNER_ORG_ID` (see § "Trust an org for the instance-builtin runner profile" above). The migration in #761 backfilled every pre-existing org to `kind='instance_builtin'`; the orchestrator now resets that backfill to `none` at boot for every org not in the id allowlist.

**Bridge worker.** A one-release back-compat worker in `apps/runner/src/main.ts` consumes any leftover jobs from the legacy `runner.step` queue and processes them with the same handler used for `runner.step.instance`. It logs a warning on every job picked up so operators can confirm the legacy queue has drained. The bridge worker is removed in the next minor release.

**Verification.** After deploy:

```sh
# Both queues exist; new dispatches land in the renamed queue.
redis-cli -u "$REDIS_URL" zcard bull:runner.step:waiting        # should trend to 0
redis-cli -u "$REDIS_URL" zcard bull:runner.step.instance:waiting

# Per-org agent queues appear lazily when an org with kind=agent dispatches.
redis-cli -u "$REDIS_URL" keys 'bull:runner.step.agent.*'
```

**Source.** `apps/orchestrator/src/orchestrator.ts:enqueueRunnerStep` is the dispatch chokepoint. ADR: [0005](../adrs/0005-per-profile-queues.md).

---

### BYO runner agent — enrol your first agent
<a id="byo-runner-agent"></a>

Orgs that can't use the built-in runner run `ghcr.io/mergecrew/runner-agent` on their own machine. Setup (Settings → Runner profile, then Settings → Agent tokens), Docker Compose and systemd examples, limits and troubleshooting are in [runner agent](34-runner-agent.md). Nothing needs to change on the deployment beyond what this runbook already covers: the API serves the agent endpoints, and long-polls use their own Redis connections (`RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG`, `REDIS_BLOCKING_POOL_MAX`).

---

## Recipes

### Deploy to an Ubuntu host

<a id="deploy-ubuntu"></a>
<a id="deploy-ec2"></a>

Reference deployment for a single-operator self-host: one Ubuntu LTS host (24.04, x86_64 or arm64; a cloud VM or bare metal) runs the full mergecrew stack via `docker compose`, with Postgres 18 installed natively on the host. The operator's own org is the only one allowed to use the host's docker daemon for sandbox isolation. Other people who sign up land on `runner_profile.kind = 'none'` and have to BYO via `runner-agent` or `fargate-byo`.

**1. Provision the host.** 2 vCPU / 4 GB RAM minimum, 4 vCPU / 8 GB if runs use the docker sandbox driver. Firewall: SSH from your IP, 80/443 for the reverse proxy, nothing else. At least 30 GB of disk: the service images, the per-stack sandbox images and per-run workspaces add up, and a deploy needs room for the new images next to the old ones (`scripts/deploy.sh` stops early when free space is low).

**2. Install Docker + the compose plugin** from Docker's apt repository (Ubuntu's own `docker.io` package works too, but its compose plugin lags):

```sh
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker "$USER"
# Log out + back in so the docker group membership takes effect.
```

The docker group's GID differs between hosts (the package picks the next free system GID), so `.env` names it in `DOCKER_GID` (step 3); only the `docker-proxy` service uses it. Ubuntu uses AppArmor rather than SELinux, so the compose bind mounts need no `:z` / `:Z` flags.

**2b. Install Postgres 18** from the PostgreSQL project's apt repository (PGDG), with pgvector:

```sh
sudo apt-get install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y postgresql-18 postgresql-18-pgvector
```

Then create the roles and allow the docker bridge as described in [VM deploy § 6a](19-vm-deploy.md#6a-provision-postgres-roles-host-installed-postgresql).

**3. Workspace dir and Docker socket group.** The supervisor and the host daemon must see the same path for sandbox `-v` flags to resolve; compose bind-mounts `/var/mergecrew/work` and `/var/mergecrew/cache`, and the one-shot `prepare-volumes` service gives them to uid 10003 (the runner and its sandboxes). Make sure no host account uses uids 10001–10005 (see [VM deploy § 5](19-vm-deploy.md#5-docker-api-proxy-and-service-uids)). The restricted Docker API proxy needs the socket's group id in `.env` (step 4):

```sh
stat -c %g /var/run/docker.sock    # → DOCKER_GID in .env
```

**4. Clone + configure.**

```sh
git clone https://github.com/mergecrew/mergecrew.git
cd mergecrew
cp .env.example .env
# Edit .env. Minimum to set:
#
#   MERGECREW_OWNER_ORG_ID=<org uuid>      # set after creating your org; enables instance_builtin
#   MERGECREW_TRUSTED_ORG_IDS=             # leave empty for single-tenant
#   DOCKER_GID=<gid of /var/run/docker.sock>  # docker-proxy; required by check-prod-env.sh
#   REDIS_PASSWORD=<32+ url-safe chars>    # `openssl rand -hex 32`; also put it in REDIS_URL
#   REDIS_URL=redis://:<REDIS_PASSWORD>@redis:6379
#   KMS_MASTER_KEY=base64:<32 bytes>       # `openssl rand -base64 32`
#   MERGECREW_STEP_CREDENTIAL_KEY=<32+ chars>  # `openssl rand -hex 32`; per-step runner credentials
#   GITHUB_APP_* …                         # see the GitHub App setup doc
#   DATABASE_URL=         # mergecrew_app      (runtime, RLS enforced)
#   DATABASE_SYSTEM_URL=  # mergecrew_system   (runtime, cross-tenant, DML only) — required
#   DATABASE_MIGRATE_URL= # mergecrew_migrator (migrate service only)
#   SKILL_SIGNING_KEY=<32+ chars>          # `openssl rand -hex 32`; required by check-prod-env.sh
chmod 600 .env
./scripts/check-prod-env.sh
```

Create the three database roles first with `infra/sql/native-bootstrap.sql` (host-installed Postgres; see [`infra/sql/README.md`](../../infra/sql/README.md) and [VM deploy § 2](19-vm-deploy.md#2-provision-postgres-roles-host-installed-postgresql)). Keep one `.env`: `docker-compose.prod.yml` hands each service only the variables on its `environment:` allowlist ([VM deploy § 3](19-vm-deploy.md#3-environment-layout)). The full list of required variables is in [VM deploy § Required environment](19-vm-deploy.md#required-environment).

> **Trust is by org id.** Create your org first, then copy its `organizations.id` into `MERGECREW_OWNER_ORG_ID` and restart the API + orchestrator. Creating or renaming an org to any slug grants nothing.

**5. Boot.**

```sh
./scripts/deploy.sh    # preflight, build, migrate (as mergecrew_migrator), up -d --wait
```

`docker-compose.prod.yml` has no default image tag. `deploy.sh` uses `MERGECREW_TAG` from the shell or `.env`, and otherwise tags the build with the checked-out commit SHA. Add `MERGECREW_TAG=<that tag>` to `.env` so manual `docker compose -f docker-compose.prod.yml …` commands find the images.

**6. Verify.**

| Check                        | Command                                                                                                  | Expected                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| All services healthy         | `docker compose -f docker-compose.prod.yml ps`                                                           | every app row `healthy` (each has a `/healthz` healthcheck)                                                              |
| No migrator creds at runtime | `docker inspect mergecrew-runner --format '{{range .Config.Env}}{{println .}}{{end}}' \| grep DATABASE_` | `DATABASE_URL` + `DATABASE_SYSTEM_URL` only                                                                              |
| Docker API through the proxy | `docker exec mergecrew-runner docker version`                                                            | prints the server version; `docker ps` and `docker inspect mergecrew-api` from the runner are refused                    |
| Sandbox driver active        | `docker logs mergecrew-runner \| grep -i sandbox`                                                        | `sandbox driver: docker (per-run container isolation enabled)` — **not** the multi-line `UNSANDBOXED RUNNER MODE` banner |
| Orphan sweep ran             | same logs                                                                                                | `orphan sweep complete` info entry (zero candidates on a fresh box)                                                      |
| Per-step sandbox lands       | trigger a run, then `docker ps` on the host                                                              | a `mergecrew-<runId>-<8 hex>` container appears for the duration of the step                                             |

**7. Multi-tenancy gate (already shipped — [ADR-0006](../adrs/0006-trusted-org-gating.md)).**

When someone else signs up and creates an org:

- A brand-new org can't be in `MERGECREW_OWNER_ORG_ID` / `MERGECREW_TRUSTED_ORG_IDS` (its UUID didn't exist yet), so they get `runner_profile.kind = 'none'` and **cannot start runs** until they configure a BYO profile from the Settings → Runner page. The API enforces this in three layers: defaulted at signup, blocked on profile update, blocked at run-start. See [Trust an org for the instance-builtin runner profile](#trusted-orgs).

To onboard the BYO agent path for non-trusted orgs, see [`34-runner-agent.md`](34-runner-agent.md).

**8. Hardening.**

The runner never holds the Docker socket: it reaches it through two restricted API proxies that also refuse any sandbox create or image pull outside the sandbox policy, and every service runs with no capabilities, `no-new-privileges`, a read-only root filesystem and a dedicated uid ([VM deploy § 5](19-vm-deploy.md#5-docker-api-proxy-and-service-uids)). For multi-operator or regulated deployments, add one or more of the options in [Docker socket security](37-runner-docker-sock-security.md):

- A daemon-side authorization plugin, when the host runs other workloads too (it covers every client of the daemon).
- Run **rootless docker** on the host (daemon access then only grants that user's privileges, not root).
- Set `RUNNER_OCI_RUNTIME=runsc` (gVisor) or `sysbox-runc` so per-step sandboxes are double-isolated.

**Source.** EPIC [#828](https://github.com/mergecrew/mergecrew/issues/828). `infra/docker/Dockerfile.runner` + `runner-entrypoint.sh` (#829), `docker-compose.prod.yml` runner, `docker-policy` and `docker-proxy` services.

---

### Optional: container-namespace egress enforcement
<a id="egress-namespace"></a>

Mergecrew enforces project egress allowlists at **two** layers when configured:

1. **Skill layer** (always on). `packages/skills/src/egress-policy.ts` checks every HTTP-bound skill call against the project's `runner.egress.allow` and blocks pre-flight. This is the load-bearing piece for v1; sufficient for most deployments.
2. **Container namespace + DNS layer** (opt-in). The sandbox container joins a docker network whose nftables ruleset default-drops outbound traffic except to the allowlist, and a per-run DNS resolver returns NXDOMAIN for hostnames outside the project's list. Closes the "build script bypasses skills + connects by IP" path.

Enable the second layer when you don't trust step code to stay inside the skill API (e.g. you run arbitrary `npm install` / `pip install` from untrusted lockfiles).

**1. Provision the network + nftables ruleset (one-time, host-side):**

```sh
sudo bash scripts/provision-egress-network.sh
```

Creates the `mergecrew-egress` docker bridge network and writes `/etc/nftables.d/mergecrew-egress.conf` with a default-drop ruleset whose `allowlist_v4` set the operator populates from project configs. See [`23-runner-network-policy.md`](23-runner-network-policy.md) for the rule mechanics.

**2. Uncomment the opt-in blocks in `docker-compose.prod.yml`:**

- The `runner-dns` service block (builds `infra/docker/Dockerfile.runner-dns`).
- The `egress` external network at the bottom.

Then:

```sh
docker compose -f docker-compose.prod.yml up -d runner-dns
RESOLVER_IP=$(docker inspect mergecrew-runner-dns | jq -r '.[].NetworkSettings.Networks["mergecrew-egress"].IPAddress')
echo "RUNNER_EGRESS_NETWORK=mergecrew-egress" >> .env
echo "RUNNER_DNS_RESOLVER=$RESOLVER_IP"       >> .env
docker compose -f docker-compose.prod.yml up -d runner
```

**3. Verify:**

```sh
# Trigger a run with `runner.egress.allow` set in the project's mergecrew.yaml.
docker exec <sandbox-id> nslookup api.github.com   # resolves
docker exec <sandbox-id> nslookup evil.com         # NXDOMAIN
sudo nft -j list counters table inet mergecrew     # blocked-outbound counter ticks up
```

**Rollback.** Comment the two compose blocks again and unset `RUNNER_EGRESS_NETWORK` / `RUNNER_DNS_RESOLVER` in `.env`. The driver falls back to `--network none` for projects that declare an allowlist, which is a safe baseline (the skill layer still enforces).

**Source.** EPIC [#828](https://github.com/mergecrew/mergecrew/issues/828) / [#834](https://github.com/mergecrew/mergecrew/issues/834). Mechanics: [`23-runner-network-policy.md`](23-runner-network-policy.md). DNS service: `apps/runner-dns/`.

---

### Rotate KMS_MASTER_KEY
<a id="rotate-kms"></a>

The current `decryptDevOnly` path doesn't support multiple keys at once — there's no `KMS_PREVIOUS_KEY` fallback. A rotation is a re-encrypt operation, not a key swap.

```sh
# 1. Generate a new key
NEW_KEY="base64:$(openssl rand -base64 32)"
echo "$NEW_KEY"  # save this in your secrets manager BEFORE proceeding

# 2. Stop the api + runner (keeps writes from racing the rotation)
docker compose stop api runner orchestrator worker-cron

# 3. Run the re-encrypt script (NOT YET IMPLEMENTED — tracked separately)
#    For now, the safe path is to manually re-add every encrypted secret
#    after the swap, using the UI. There's no in-place re-encrypt today.

# 4. Update KMS_MASTER_KEY in your env
sed -i "s|^KMS_MASTER_KEY=.*|KMS_MASTER_KEY=$NEW_KEY|" .env

# 5. Restart
docker compose up -d
```

**Status.** An in-place re-encrypt script is not yet shipped. Until it is, a rotation means "re-add every credential through the UI."

### Upgrade Postgres

<a id="upgrade-postgres"></a>

Mergecrew targets Postgres 18 (16 and 17 still work). Nothing in this repo upgrades a database for you: plan the upgrade, take a backup first, and keep it until the new cluster has run for a while.

**Host-installed Postgres on Ubuntu / Debian (PGDG packages).** `pg_upgradecluster` copies (or, with `--method=upgrade --link`, hard-links) the old cluster into a new major and switches the port over:

```sh
# 0. Back up, and stop the stack so nothing writes during the upgrade.
sudo -u postgres pg_dump -Fc mergecrew > mergecrew-pre-18.dump
docker compose -f docker-compose.prod.yml stop
# 1. Install 18 next to 16. The package creates an empty "18/main"
#    cluster on the next port; drop it so the upgrade can create its own.
sudo apt-get install -y postgresql-18 postgresql-18-pgvector
sudo pg_dropcluster 18 main --stop
# 2. Upgrade 16/main to 18/main. The new cluster takes over 16's port
#    and starts; 16/main is left stopped on another port.
sudo pg_upgradecluster -v 18 16 main
# 3. Bring the stack back (the deploy runs any pending migrations).
./scripts/deploy.sh
# 4. Once everything checks out, remove the old cluster.
sudo pg_dropcluster 16 main
```

`pg_upgradecluster` carries over roles, grants, `pg_hba.conf` and `postgresql.conf`. Check that `listen_addresses` and the docker-bridge `pg_hba.conf` line survived ([VM deploy § 6a](19-vm-deploy.md#6a-provision-postgres-roles-host-installed-postgresql)). pgvector needs the `postgresql-18-pgvector` package installed before the upgrade, or the upgrade check fails on the `vector` extension.

**The compose stacks (`docker-compose.yml`, `docker-compose.full.yml`).** These moved to a new volume rather than upgrading the old one. See [Upgrading the local Postgres to 18](01-overview.md#upgrading-the-local-postgres-to-18).

### Backup + restore Postgres
<a id="backup-postgres"></a>

```sh
# Backup (host-side; compose stack must be running)
docker compose exec -T postgres pg_dump -U mergecrew -Fc mergecrew > mergecrew-$(date +%Y%m%d).dump

# Restore into a fresh DB
docker compose down -v   # wipes the existing volume
docker compose up -d postgres
sleep 5
cat mergecrew-YYYYMMDD.dump | docker compose exec -T postgres pg_restore -U mergecrew -d mergecrew --clean --if-exists
docker compose up -d
```

The pg_dump above captures schema + data. The pgvector embeddings come through transparently. RLS policies survive because they're DDL.

### Configure outbound email (Resend or SMTP)
<a id="configure-email"></a>

Mergecrew sends two kinds of outbound email: magic-link sign-ins and the daily digest. Both share one provider config in `packages/adapters-comms/src/env.ts`. Two transports are wired today: SMTP and Resend.

**Resend (recommended for self-hosted small teams):**

```env
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_xxxxxxxxxxxxxxxxxxxxxxxx
MERGECREW_EMAIL_FROM=noreply@yourdomain.com  # must be a verified Resend domain
```

**SMTP (for an existing relay or self-hosted MTA):**

```env
EMAIL_PROVIDER=smtp
SMTP_URL=smtps://user:pass@smtp.example.com:465
MERGECREW_EMAIL_FROM=noreply@yourdomain.com
```

`EMAIL_PROVIDER=auto` (default) picks Resend if `RESEND_API_KEY` is set, otherwise SMTP. Setting neither disables email entirely — the orchestrator's `emailEnabledFromEnv()` gate short-circuits the digest worker and magic-link send, so no jobs queue up waiting for a configuration that will never arrive.

**Verify:** trigger a magic-link login (`/login` → "Continue with email") and watch `apps/api` logs for `magicLink: sent`. A Resend misconfiguration surfaces as a 403 in the logs; an SMTP misconfiguration as an ETIMEDOUT or `auth failed`. The `EmailClient` doesn't retry — there's no inbox spam if a config is wrong.

**Source.** `packages/adapters-comms/src/email.ts`, `packages/adapters-comms/src/env.ts`.

---

### Switch LLM provider for an existing project
<a id="switch-llm"></a>

Switching providers mid-project is safe — runs are stateless across the provider boundary, and prompts are stored alongside the model invocations, not in the agent code.

1. Settings → LLM providers → add the new provider (Anthropic / OpenAI / Bedrock) with its API key. Bedrock takes a Bedrock API key or an AWS access key pair, plus a region.
2. Settings → LLM profiles. Either edit the active profile to put the new provider at the top of the preference order, OR create a new profile and set it as the project default in project settings.
3. The next run picks up the new provider. No data migration is needed.

**Watch for:** cost tracking needs a price for the model. The built-in price list (`packages/db/src/model-prices.ts`, written to `model_price_table` by the seed) covers the current Anthropic, OpenAI and Bedrock models; dated IDs and Bedrock geo profiles resolve to those rows. A model with no price is charged at the provider's highest listed rate and the run timeline shows `MODEL_PRICE_MISSING`; add a `model_price_table` row (new `effective_at`, never edit an old one) to price it exactly. It is picked up within five minutes.

**Different models per agent.** To run some agents on another model, for example the coder on Amazon Ergo and the reviewer on Claude Sonnet 5.5, set `model:` on those agents in the lifecycle YAML as `<providerKind>/<modelId>`:

```yaml
agents:
  coder:
    model: bedrock/global.amazon.ergo-1.0
  reviewer:
    model: bedrock/global.anthropic.claude-sonnet-5-5 # or anthropic/claude-sonnet-5-5
```

The model must be in that provider's model list (Settings → LLM providers). An agent whose model no provider declares falls back to the profile's preference order. So does a step that needs a feature the model lacks, such as vision on Ergo.

### Restart a worker without losing in-flight runs
<a id="safe-restart"></a>

The runner uses BullMQ with `removeOnComplete: 1000`. In-flight jobs survive a SIGTERM as long as you let the worker drain:

```sh
# 1. Signal the worker to stop accepting new jobs but finish active ones.
docker compose stop --timeout 60 runner

# 2. Confirm: redis-cli zcard bull:runner.step:active → 0 means all active jobs drained.

# 3. Start it back up.
docker compose start runner
```

If a job is stuck for longer than the stop timeout, Docker sends SIGKILL. The orchestrator's heartbeat sweeper (see [`05-operator-runbook.md#step-stuck-running`](05-operator-runbook.md#step-stuck-running)) will re-dispatch the orphan within `ORCHESTRATOR_HEARTBEAT_STALE_AFTER_MS` (default 90s).

### BullMQ queue cleanup
<a id="bullmq-cleanup"></a>

A wedged queue can usually be drained without nuking Redis state. From the UI: Org settings → Queues → pick the queue → "Drain stuck." For SQL-level emergencies:

```sh
# List queue names + sizes
docker compose exec redis redis-cli --no-raw -c "EVAL \"return redis.call('keys', 'bull:*:wait')\" 0"

# Drain a specific queue (replace <queue>)
docker compose exec redis redis-cli DEL bull:<queue>:wait bull:<queue>:active bull:<queue>:delayed bull:<queue>:failed
```

`FLUSHALL` against the whole Redis is a nuclear option — it kills BullMQ progress markers, scheduling state, and any pubsub messages in flight. Only use it on a fresh dev instance.

---

## Where to look first

When the symptom isn't in the table above:

### Per-service logs

| Service | Compose | Kubernetes |
|---|---|---|
| api | `docker compose logs api` | `kubectl logs deploy/mergecrew-api` |
| orchestrator | `docker compose logs orchestrator` | `kubectl logs deploy/mergecrew-orchestrator` |
| runner | `docker compose logs runner` | `kubectl logs deploy/mergecrew-runner` |
| worker-cron | `docker compose logs worker-cron` | `kubectl logs deploy/mergecrew-worker-cron` |
| web | `docker compose logs web` | `kubectl logs deploy/mergecrew-web` |

Add `--since 10m --tail=200` to scope the noise.

### Postgres tables worth reading

| Table | What it tells you |
|---|---|
| `audit_logs` | Every state-changing action with actor + payload (retention 90d via worker-cron) |
| `daily_runs` | Run-level lifecycle: status, started_at, finished_at, failure_reason |
| `agent_steps` | Per-step status, heartbeat_at, attempts, failure_reason |
| `llm_invocations` | One row per model call: tokens, usd, latency_ms |
| `eval_runs` | Nightly eval pass-rate over time (#298–305) |
| `webhook_deliveries` | Outbound webhook status, retries, response codes |

### Redis keys worth knowing

| Key pattern                         | What it is                                                       |
| ----------------------------------- | ---------------------------------------------------------------- |
| `bull:<queue>:wait`                 | Waiting jobs                                                     |
| `bull:<queue>:active`               | Currently-processing jobs                                        |
| `bull:<queue>:delayed`              | Delayed jobs (sorted set, score = ms timestamp)                  |
| `bull:<queue>:failed`               | Failed jobs with retry exhausted                                 |
| `mergecrew:run:cancel:<runId>`      | Pubsub channel — orchestrator publishes here when a user cancels |
| `runner-agent:queue:<orgId>`        | Steps waiting for an org's bring-your-own runner                 |
| `runner-agent:claim:<stepId>`       | Which runner agent claimed a step                                |
| `runner-agent:sandbox-ops:<stepId>` | Sandbox operations waiting for that step's runner agent          |

Redis requires a password with `docker-compose.prod.yml`: `docker exec -e REDISCLI_AUTH="$REDIS_PASSWORD" mergecrew-redis redis-cli …`, or `redis-cli -u "$REDIS_URL"` from a host with the URL.

---

## Related

- [Operator runbook](05-operator-runbook.md) — application-level failures (stuck step, budget exhaustion, etc.)
- [Observability](04-observability.md) — `/healthz`, `/readyz`, `/metrics`
- [Anomaly digest](14-anomaly-digest.md) — what the digest tells you about app health
- [Evals](15-evals.md) — debugging an eval regression
