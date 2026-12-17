# Self-hosting

This page is for running your own production Mergecrew: what the pieces are, how to deploy them on one Linux host with `docker-compose.prod.yml`, which settings you must provide, and how to keep the instance healthy. To try Mergecrew on your laptop first, see [Getting started](getting-started.md).

## What you run

| Piece                           | What it does                                                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `web`                           | The Next.js UI. Talks to the API; never touches the database.                                                                    |
| `api`                           | The HTTP API, webhooks, and the endpoints bring-your-own runners poll.                                                           |
| `orchestrator`                  | Schedules runs, dispatches agent steps, re-dispatches steps whose runner died.                                                   |
| `runner`                        | Runs agent steps: calls the model and runs commands in per-step sandbox containers.                                              |
| `worker-cron`                   | Periodic jobs: schedules, digests, nightly evals, cleanup.                                                                       |
| Redis                           | Job queues and live run events. Password-protected, on an internal network.                                                      |
| `docker-policy`, `docker-proxy` | Restricted Docker API in front of the host's Docker socket, for the runner's sandboxes ([Runners](runners.md#docker-api-proxy)). |
| `runner-egress-proxy`           | The sandboxes' only way out: package registries and the hosts each project allows ([Runners](runners.md#network-egress)).        |
| `prepare-volumes`, `migrate`    | One-shot jobs: fix data directory ownership, apply database migrations.                                                          |
| Postgres 18                     | All state. Usually installed on the host, or managed. Needs `pgvector`, `uuid-ossp`, `pgcrypto`.                                 |
| Transcript store                | Agent transcripts: an S3-compatible bucket or a local directory.                                                                 |

Postgres is used through three roles, so tenant isolation is enforced by row-level security (RLS) in the database, not only in code:

- `mergecrew_app` (`DATABASE_URL`): the runtime role, RLS enforced.
- `mergecrew_system` (`DATABASE_SYSTEM_URL`): cross-tenant system queries; bypasses RLS but can only read and write rows, owns nothing.
- `mergecrew_migrator` (`DATABASE_MIGRATE_URL`): owns the tables; used only by the `migrate` job.

Every service runs with no Linux capabilities, `no-new-privileges`, a read-only root filesystem and its own uid (10001–10006). Each container gets only the environment variables on its allowlist in `docker-compose.prod.yml`, so `web` never sees a database URL and the runner never sees the encryption key. More detail: [Architecture](internals/architecture.md) and [Security](internals/security.md).

## Deploy on a single host

This is the supported production path: one Ubuntu 24.04 host (x86_64 or arm64, cloud VM or bare metal), Postgres on the host, a reverse proxy on the host, and everything else in Docker.

### 1. Provision the host

- **Size:** 4 vCPU / 8 GB RAM is comfortable with the built-in runner; 2 vCPU / 4 GB works if every organization brings its own runner. At least 30 GB of disk for images, sandbox images and run workspaces.
- **Firewall:** SSH from your address, 80 and 443 for the reverse proxy, nothing else.
- **Uids:** make sure no host account uses uid or gid 10001–10005 (`getent passwd 10001 10002 10003 10004 10005`, same with `getent group`).

### 2. Install Docker and Postgres

Install Docker Engine and the compose plugin from Docker's apt repository, then Postgres 18 with pgvector from the PostgreSQL apt repository:

```sh
sudo apt-get install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y postgresql-18 postgresql-18-pgvector
```

Postgres 16 and 17 also work. A managed Postgres works too, as long as the three roles exist.

### 3. Create the database roles

Clone the repo (any path; `/srv/mergecrew` here), then create the roles and set their passwords:

```sh
git clone https://github.com/mergecrew/mergecrew.git /srv/mergecrew && cd /srv/mergecrew
sudo -u postgres psql -f infra/sql/native-bootstrap.sql
sudo -u postgres psql -c '\password mergecrew_app'
sudo -u postgres psql -c '\password mergecrew_system'
sudo -u postgres psql -c '\password mergecrew_migrator'
```

Containers reach the host's Postgres as `host.docker.internal`. Add the Docker bridge gateway (usually `172.17.0.1`) to `listen_addresses`, allow the bridge range in `pg_hba.conf`, and reload Postgres:

```
host  mergecrew  mergecrew_app,mergecrew_system,mergecrew_migrator  172.16.0.0/12  scram-sha-256
```

See [`infra/sql/README.md`](../infra/sql/README.md) for what each role may do.

### 4. Configure `.env`

```sh
cp .env.example .env && chmod 600 .env
echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" >> .env
```

Then fill in the [required settings](#required-settings). Keep a single `.env` next to `docker-compose.prod.yml`. `.env.example` describes every variable; it is written for local development, so change its dev values (`NODE_ENV=development`, the `test` AWS keys, the placeholder secrets).

Check your work before deploying:

```sh
./scripts/check-prod-env.sh
```

It checks the database role split, the Redis password, the signing keys, the sandbox driver, `DOCKER_GID` and that dev auto-login is off, and it changes nothing.

### 5. Deploy

```sh
./scripts/deploy.sh
```

`deploy.sh` runs the preflight check, makes sure there's enough free disk (`DEPLOY_MIN_FREE_GB`, default 10), builds every image on the host, applies migrations as `mergecrew_migrator`, and starts the stack with `up -d --wait`. It fails if a service doesn't turn healthy within `DEPLOY_WAIT_TIMEOUT` seconds (default 180). It's safe to re-run.

Images are tagged with `MERGECREW_TAG`, or with the checked-out commit when unset. Add `MERGECREW_TAG=<that tag>` to `.env` so manual `docker compose -f docker-compose.prod.yml ...` commands work.

### 6. Check it

```sh
docker compose -f docker-compose.prod.yml ps                 # every service healthy
docker logs mergecrew-runner 2>&1 | grep 'sandbox driver'    # "sandbox driver: docker (...)"
docker exec mergecrew-runner docker version                   # works through the proxies
docker exec mergecrew-runner docker ps 2>&1 | tail -1          # refused: the runner can't list containers
docker logs mergecrew-runner 2>&1 | grep 'sandbox egress'     # "through the egress proxy" once RUNNER_EGRESS_PROXY_SECRET is set
```

Then sign in, create your organization, and [trust it for the built-in runner](#trusted-orgs) if you want to use the host's runner.

## Required settings

`check-prod-env.sh` checks the ones marked **preflight**; `docker compose` refuses to start without the ones marked **compose**; the API and web refuse to start in production while the ones marked **boot** are missing or still a placeholder.

| Variable                                                      | Checked by         | Value                                                                                                                |
| ------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                    |                    | `production` (or remove the line; compose defaults to it).                                                           |
| `MERGECREW_TAG`                                               | compose            | Image tag; `deploy.sh` defaults it to the commit.                                                                    |
| `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `DATABASE_MIGRATE_URL` | preflight          | The three roles above, at `host.docker.internal:5432`. Runtime URLs may not use the migrator.                        |
| `REDIS_PASSWORD`, `REDIS_URL`                                 | preflight, compose | `openssl rand -hex 32`; `REDIS_URL=redis://:<password>@redis:6379`.                                                  |
| `KMS_MASTER_KEY`                                              | boot               | `echo "base64:$(openssl rand -base64 32)"`. Encrypts stored credentials; back it up.                                 |
| `JWT_SECRET`, `NEXTAUTH_SECRET`, `BFF_TRUST_TOKEN`            | boot               | `openssl rand -hex 32` each.                                                                                         |
| `MERGECREW_STEP_CREDENTIAL_KEY`                               | preflight          | `openssl rand -hex 32`. Signs per-step runner credentials. Must differ from the next one.                            |
| `SKILL_SIGNING_KEY`                                           | preflight          | `openssl rand -hex 32`. Without it the runner refuses commits, PRs and deploys.                                      |
| `RUNNER_EGRESS_PROXY_SECRET`                                  | preflight          | `openssl rand -hex 32`, different from the two keys above. Without it build sandboxes have no network, so installs and tests that download packages fail ([Runners](runners.md#network-egress)). |
| `DOCKER_GID`                                                  | preflight, compose | Group id of `/var/run/docker.sock`.                                                                                  |
| `MERGECREW_DEV_AUTO_LOGIN`                                    | preflight, boot    | `false`.                                                                                                             |
| `NEXTAUTH_URL`, `WEB_BASE_URL`                                |                    | Your public URL, for example `https://mergecrew.example.com`.                                                        |
| `MERGECREW_PUBLIC_API_BASE_URL`, `MERGECREW_API_BASE_URL`     |                    | The public URL where `/v1/` reaches the API. GitHub redirects and per-step runners (GitHub Actions, Fargate) use it. |
| `GITHUB_APP_*`                                                |                    | See [Connect a repo](connect-repo.md). `GITHUB_APP_WEBHOOK_SECRET` is required for webhooks.                         |
| `TRANSCRIPT_LOCAL_DIR` or `TRANSCRIPT_S3_BUCKET`              |                    | `/var/mergecrew/transcripts` (a volume in the compose file), or a bucket. Unset: transcripts aren't kept.            |
| `MERGECREW_OWNER_ORG_ID`, `MERGECREW_TRUSTED_ORG_IDS`         |                    | Organizations allowed on the built-in runner ([below](#trusted-orgs)).                                               |

Optional settings you'll likely touch: `SMTP_URL` or `RESEND_API_KEY` plus `MERGECREW_EMAIL_FROM` for sign-in links and digests; `SLACK_BOT_TOKEN`; `RUNNER_CONCURRENCY` (default 4); the sandbox ceilings and images in [Runners](runners.md#runner-workspace-images); `RUNNER_IMAGE_VARIANT=slim` for a smaller runner image when it uses a container sandbox; per-service `*_CPU_LIMIT` / `*_MEM_LIMIT` and `REDIS_MAXMEMORY`. LLM keys are not deployment settings: each organization adds its own ([LLM providers](llm-providers.md)).

## GitHub App and sign-in

Mergecrew connects to repos through a GitHub App you register, and GitHub sign-in reuses that App's OAuth client. The App's settings, permissions, callback URLs and the matching variables are in [Connect a repo](connect-repo.md). Google sign-in uses `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`; email sign-in links need an email provider.

## TLS and the reverse proxy

The compose file publishes `web` on `127.0.0.1:3000` and `api` on `127.0.0.1:4000` only (`WEB_HOST_PORT` / `API_HOST_PORT` change the host side). Put one reverse proxy with TLS in front, on the host. Route `/v1/` to the API (webhooks, the GitHub install callback and bring-your-own runners use it) and everything else to the web app. With Caddy, which gets certificates on its own:

```
mergecrew.example.com {
    handle /v1/* {
        reverse_proxy 127.0.0.1:4000
    }
    handle {
        reverse_proxy 127.0.0.1:3000
    }
}
```

The API trusts exactly one proxy hop for client addresses, so don't chain proxies. A separate API hostname works too; then point `MERGECREW_PUBLIC_API_BASE_URL` and `MERGECREW_API_BASE_URL` at it, and give runners that URL as `--api-url`. Bring-your-own runners long-poll for up to 30 seconds, so keep the proxy's idle timeout at 35 seconds or more.

## Trust an org for the built-in runner

<a id="trusted-orgs"></a>

New organizations start with no runner and have to bring their own. Only organizations whose id is listed in `MERGECREW_OWNER_ORG_ID` or `MERGECREW_TRUSTED_ORG_IDS` can pick the built-in runner (or AWS Fargate in your account). Trust is by organization id, never by slug: any admin can rename an organization.

1. Create the organization in the UI, then look up its id:

   ```sh
   sudo -u postgres psql -d mergecrew -c "select id, slug from organizations where slug = 'acme';"
   ```

2. Put it in `.env`. A single-team install usually sets only the owner; add more ids comma-separated:

   ```sh
   MERGECREW_OWNER_ORG_ID=6f1c0000-0000-4000-8000-000000000000
   MERGECREW_TRUSTED_ORG_IDS=
   ```

3. Recreate the services that read it: `docker compose -f docker-compose.prod.yml up -d api orchestrator worker-cron`.
4. On **Settings → Runner profile**, pick **Built-in runner** and save.

At startup the orchestrator switches any organization that isn't listed back to no runner, and it checks trust again on every dispatch. `GET /api/v1/orgs/<slug>/runner-profile` shows `isTrustedForInstanceBuiltin` for an organization.

## Upgrade and roll back

```sh
cd /srv/mergecrew
git fetch origin && git checkout <commit or release tag>
./scripts/deploy.sh
```

Migrations run automatically as part of the deploy, before the new services start. If a release needs a new setting, the preflight stops the deploy with a message naming it, before the running stack is touched.

To roll back, check out the previous commit and run `deploy.sh` again. Migrations only go forward, so this works only when the older version is compatible with the current schema; otherwise restore a backup taken before the upgrade.

Builds leave old images behind. `deploy.sh` keeps the build cache under `DEPLOY_BUILD_CACHE_MAX` (default `5gb`); run `docker image prune -f` now and then for the rest.

**Postgres major upgrades** (for example 16 to 18 on Ubuntu) use the distribution's tools. Back up first, stop the stack, then:

```sh
sudo apt-get install -y postgresql-18 postgresql-18-pgvector
sudo pg_dropcluster 18 main --stop          # the empty cluster the package created
sudo pg_upgradecluster -v 18 16 main        # 18 takes over 16's port
./scripts/deploy.sh
sudo pg_dropcluster 16 main                 # once everything checks out
```

Check that `listen_addresses` and the Docker bridge line in `pg_hba.conf` carried over.

**Queue library upgrades** (BullMQ 5 to 6, for example) need no migration step. The new version reads the jobs the old one left in Redis as they are, so deploy as usual and let `deploy.sh` restart every service together; don't keep old and new services running side by side for longer than the restart. Waiting and delayed jobs run on the new version, and jobs that were running when the old services stopped are retried once their lock expires, as on any restart. BullMQ 6 refuses legacy repeatable-job data, which Mergecrew doesn't create: `redis-cli --scan --pattern 'bull:*:repeat'` prints nothing. Rolling back with `deploy.sh` works too. The Redis client opens connections with RESP3 (`HELLO 3`) and falls back to RESP2 on Redis older than 6; a proxy in front of Redis that rejects `HELLO` with some other error fails the connection.

## Back up and restore

Back up, off the host:

- **The database:** `sudo -u postgres pg_dump -Fc mergecrew > mergecrew-$(date +%F).dump`. RLS policies and pgvector data come with it.
- **`.env`**, above all `KMS_MASTER_KEY`. Without the same key, every stored credential in a restored database is unreadable.
- **`./secrets`** (the GitHub App private key) and, if you use local transcripts, the `transcripts` volume.

Redis holds queues and live events only; runs in flight when it's lost fail and can be retried.

To restore on a fresh host: run `native-bootstrap.sql` (it creates the roles, the database and the extensions), restore as the Postgres superuser with `sudo -u postgres pg_restore -d mergecrew --clean --if-exists <dump>`, put back `.env` and `./secrets`, and run `./scripts/deploy.sh`.

**Changing `KMS_MASTER_KEY`.** There is no re-encryption tool. A new key makes every stored credential unreadable, so changing it means re-entering LLM provider keys and other secrets through the UI. Treat the key like the database password and keep it in a secret manager.

## Observability

**Logs.** Every service logs JSON to stdout (`LOG_LEVEL`, default `info`). Docker keeps 10 MB × 5 files per container:

```sh
docker compose -f docker-compose.prod.yml logs -f --since 10m api orchestrator runner
```

**Health.** Every service has `GET /healthz` (liveness) on its own port: api `4000`, web `3000`, orchestrator `9090`, runner `9091`, worker-cron `9092`. The API and orchestrator also have `GET /readyz`, which checks their dependencies. Compose uses these as healthchecks.

**Metrics.** The API (`:4000/metrics`) and orchestrator (`:9090/metrics`) expose Prometheus metrics:

| Metric                                    | Meaning                                                              |
| ----------------------------------------- | -------------------------------------------------------------------- |
| `mergecrew_http_requests_total`           | API requests by method, route and status class.                      |
| `mergecrew_http_request_duration_seconds` | API latency histogram.                                               |
| `mergecrew_queue_depth`                   | Jobs per queue and state (`waiting`, `active`, `delayed`, `failed`). |
| `mergecrew_orchestrator_tick_age_seconds` | Seconds since the orchestrator's stuck-step sweeper last ran.        |

The API serves `/metrics` only to scrapers on a private address that don't come through a proxy, or to requests with `Authorization: Bearer $METRICS_TOKEN`. The orchestrator's port isn't published on the host, so scrape it from a container on the compose network. Useful alerts: `mergecrew_queue_depth{state="waiting"}` that keeps growing, and a tick age over a minute.

**LLM calls and traces.** Every model call is recorded with its tokens, cost and latency (the **Cost** page, or the `llm_invocations` table), and each step's transcript goes to the transcript store. There's no built-in OpenTelemetry or Langfuse export today.

## Telemetry

Nothing leaves your instance unless both of these are true:

1. An org admin turns on **Settings → Anonymous telemetry** for an organization (off by default), and
2. you set `MERGECREW_TELEMETRY_URL` to a receiver. It's empty by default, and the project doesn't run a receiver for you.

With both, two kinds of anonymous events go to that URL:

- **Usage events** from organizations that opted in: `org.created`; `project.created` (whether setup finished); `integration.connected` (the provider kind only, such as `github` or `vercel`); `run.completed` (`done`, `failed` or `cancelled`).
- **One install ping per UTC day** from worker-cron while at least one organization has opted in: Mergecrew version, deploy kind (`compose`, `kubernetes` or `unknown`), and the number of organizations, projects, and organizations with nightly evals.

Each event carries a random install id, a timestamp and the Mergecrew version. No names, slugs, emails, user ids, repo details, prompts, model ids, costs, errors or IP addresses. The complete list of allowed fields is the type definitions in [`packages/telemetry/src/events.ts`](../packages/telemetry/src/events.ts).

- **See exactly what would be sent:** `pnpm telemetry:preview` prints the next install ping without sending anything. With telemetry on, the settings card also lists recent events.
- **Collect it yourself:** `node infra/telemetry/server.mjs` is a small receiver that appends events to a JSONL file ([`infra/telemetry/README.md`](../infra/telemetry/README.md)).
- **Opt out:** turn the toggle off for every organization, or leave `MERGECREW_TELEMETRY_URL` empty. Either one stops all of it.

## Kubernetes

There's a Helm chart for the five services in [`infra/helm/mergecrew`](../infra/helm/mergecrew/README.md). Bring your own Postgres, Redis and Ingress; the chart doesn't run migrations, so run the `ghcr.io/mergecrew/api:<tag>-migrate` image with `DATABASE_MIGRATE_URL` before each upgrade. It is less exercised than the single-host path above, so compare its settings with the [required settings](#required-settings). The chart's runner uses the default `docker` sandbox driver, which needs a Docker daemon that the chart doesn't give the pod, so it can't run agent steps yet. Running steps as Kubernetes Jobs (`RUNNER_SANDBOX=kubernetes`, the `infra/k8s/runner` chart) isn't supported yet either: the sandbox doesn't receive the repository checkout ([Runners § Kubernetes](runners.md#kubernetes)).

When something breaks, start with [Troubleshooting](troubleshooting.md).
