# Infrastructure overview

How Mergecrew is run today. Mergecrew is open source and self-hosted; there is no opinionated cloud provider. Anything with Postgres + Redis + an S3-compatible blob store and a Node 26 runtime can host it.

## Topology

Three compose files cover three ways of running Mergecrew:

| File                      | For                 | What runs in Docker                                                                                                                                   | Runner sandbox                        |
| ------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `docker-compose.yml`      | Hacking on the code | Postgres 18 + pgvector, Redis, LocalStack. The apps run natively with `pnpm dev`.                                                                     | `process` (development only)          |
| `docker-compose.full.yml` | A local trial       | Everything, with demo data, Ollama (optional profile) and MinIO. Images are built locally.                                                            | `process` with `NODE_ENV=development` |
| `docker-compose.prod.yml` | One production host | web, api, orchestrator, runner, worker-cron, Redis, `docker-policy`, `docker-proxy`, plus one-shot `prepare-volumes` and `migrate`. Postgres usually runs on the host. | `docker` (a container per step)       |

The production layout, with its networks, is drawn in the [architecture overview](../02-architecture/01-overview.md#component-map). In short:

- Every service drops all capabilities, sets `no-new-privileges`, runs with a read-only root and has its own uid.
- Redis requires a password and sits on an internal-only network that web doesn't join.
- The runner reaches Docker only through `docker-policy` and `docker-proxy`, on two more internal-only networks; `docker-policy` refuses any sandbox create or image pull outside the sandbox policy. Sandbox containers have no network unless a project declares an egress allowlist.
- The runner holds no KMS key and no GitHub App key. It gets each step's secrets from the API ([ADR-0010](../adrs/0010-step-scoped-credentials.md)).

External services are configured per org: LLM providers (Anthropic, OpenAI, Bedrock, Ollama; BYOK), the GitHub App and GitHub Actions, deploy adapters (Vercel and others), Linear, Slack and email.

## Local development

The default path for working on Mergecrew is local Docker for stateful services + native Node for the apps. See the root `README.md` for the full step-by-step.

### Stateful services (Docker)

`docker-compose.yml` defines three services:

- `postgres` — `pgvector/pgvector:0.8.7-pg18-trixie` (Postgres 18), exposed on `:5432`, data in the `postgresql_data` volume mounted at `/var/lib/postgresql`. The init scripts in `infra/sql/init` create the `mergecrew`, `mergecrew_app`, and `mergecrew_migrator` roles, the `mergecrew` database, and the `pgvector`, `uuid-ossp`, and `pgcrypto` extensions.
- `redis` — `redis:7-alpine` on `:6379`. Backs BullMQ queues and the SSE pubsub fanout.
- `localstack` — `localstack/localstack:4.14.0` (pinned by digest) on `:4566`, configured for `s3,kms`. Optional, but it lets you exercise the artifact-write paths without a cloud account.

Bring it all up:

```bash
pnpm compose:up
```

#### Upgrading the local Postgres to 18

<a id="upgrading-the-local-postgres-to-18"></a>

Compose moved from Postgres 16 to 18 (#898). The Postgres 18 images keep the cluster in a per-major directory (`PGDATA=/var/lib/postgresql/18/docker`), so the volume now mounts at `/var/lib/postgresql`, and it has a new name: `postgresql_data` instead of `postgres_data`. A checkout that ran the old compose file keeps its Postgres 16 data in the old volume, and nothing upgrades or deletes it. The first `compose:up` after the change starts an empty Postgres 18.

If the old data doesn't matter, run `pnpm db:migrate && pnpm db:seed` and you're done. To carry it over, dump from the old volume and restore into the new one. Compose prefixes volume names with the project name, which is the checkout's directory name unless `COMPOSE_PROJECT_NAME` says otherwise; `docker volume ls | grep postgres` shows both.

```bash
pnpm compose:down
# 1. Dump from the old Postgres 16 volume with a throwaway 16 container.
docker run -d --name mergecrew-pg16 -e POSTGRES_PASSWORD=unused \
  -v mergecrew_postgres_data:/var/lib/postgresql/data pgvector/pgvector:pg16
until docker exec mergecrew-pg16 pg_isready -U mergecrew; do sleep 1; done
docker exec mergecrew-pg16 pg_dump -U mergecrew -d mergecrew -Fc > mergecrew-pg16.dump
docker rm -f mergecrew-pg16
# 2. Start Postgres 18 (creates the new volume, roles and extensions).
pnpm compose:up
until docker exec mergecrew-postgres pg_isready -U mergecrew -d mergecrew; do sleep 1; done
# 3. Restore into it, then apply any newer migrations.
docker exec -i mergecrew-postgres pg_restore -U mergecrew -d mergecrew --exit-on-error < mergecrew-pg16.dump
pnpm db:migrate
```

Once the restored data looks right, drop the old volume with `docker volume rm mergecrew_postgres_data`. `docker-compose.full.yml` works the same way: use its `mergecrew-postgres` container and `-f docker-compose.full.yml` with `docker compose down` / `up -d postgres`, and run the migrate one-shot instead of `pnpm db:migrate`.

A host-installed Postgres 16 is upgraded with the distribution's tools (`pg_upgradecluster` on Ubuntu / Debian, or `pg_upgrade`), after a backup. See [the self-host runbook](16-self-host-runbook.md#upgrade-postgres).

### Apps (native Node)

```bash
pnpm install
pnpm db:migrate
pnpm db:seed
pnpm dev          # api + orchestrator + runner + worker-cron + web in watch mode
```

Default ports: web `:3000`, api `:4000`, postgres `:5432`, redis `:6379`, ollama `:11434` (if installed).

### LLM provider

Out of the box no provider is registered. The zero-cost path is local Ollama:

```bash
brew install ollama
brew services start ollama
ollama pull qwen3:4b        # small, supports tool use
```

Hosted providers (Anthropic, OpenAI, Bedrock) work via BYOK — register them through the API per the README. Credentials are envelope-encrypted at rest with `KMS_MASTER_KEY` from `.env`.

## Configuration

Configuration is driven by environment variables (`.env.example` is the source of truth; CI runs `pnpm lint:env-example`, which fails when the code or compose files read a variable `.env.example` does not document, or `.env.example` lists one nothing reads). Categories:

- **Core / DB / Redis.** `DATABASE_URL` (runtime app role, RLS enforced), `DATABASE_SYSTEM_URL` (runtime cross-tenant role: BYPASSRLS, DML only; required in production), `DATABASE_MIGRATE_URL` (table-owning role for migrations only), `REDIS_URL`, and `REDIS_PASSWORD` (required by `docker-compose.prod.yml`; `REDIS_URL` must carry it). See [`infra/sql/README.md`](../../infra/sql/README.md).
- **Object storage.** `TRANSCRIPT_S3_BUCKET` (plus `S3_ENDPOINT_URL` for MinIO / LocalStack) or `TRANSCRIPT_LOCAL_DIR` for agent transcripts; AWS credentials via `AWS_*`.
- **Auth.** `MERGECREW_DEV_AUTO_LOGIN` (default `true` outside production; `.env.example` ships `false`. With `NODE_ENV=production` the API and web refuse to start while it is `true`, unless the localhost-only override `MERGECREW_INSECURE_DEV_AUTO_LOGIN_IN_PRODUCTION=true` is set), `MERGECREW_DEV_USER_EMAIL`, `BFF_TRUST_TOKEN` (shared header the API uses to trust the BFF on `/v1/auth/exchange`), `JWT_SECRET`, `NEXTAUTH_SECRET`. Optional GitHub / Google OAuth for real sign-in.
- **Integrations.** `GITHUB_APP_*`, `VERCEL_TOKEN`, etc. — empty in dev, filled in for self-hosted deployments that need them.
- **LLM.** No deployment-wide keys: providers are BYOK per org, set through the API / Settings. `OLLAMA_URL` only tells `pnpm bootstrap` where the demo org's Ollama provider points.
- **Demo mode.** `MERGECREW_DEMO_MODE=1` (default on the `docker-compose.full.yml` path) makes every agent step return a deterministic stub instead of calling an LLM, so the full multi-agent loop, PR opening, deploy, and digest all run end-to-end with no keys configured. Set `MERGECREW_DEMO_MODE=0` once a real LLM provider is registered. The web UI shows an amber "demo mode" banner whenever the flag is on so the mode is unambiguous.
- **Email.** Two providers wired today, both BYOK: SMTP and Resend. Set `SMTP_URL=smtps://user:pass@host:port` for SMTP, or `RESEND_API_KEY` for Resend. `EMAIL_PROVIDER` (`smtp` / `resend` / `auto`) picks one explicitly; `auto` (default) prefers Resend when only the API key is set. `MERGECREW_EMAIL_FROM` overrides the sender (default `noreply@mergecrew.dev`). Source of truth: `packages/adapters-comms/src/env.ts`.
- **Encryption and signing.** `KMS_MASTER_KEY` (32-byte base64) wraps per-tenant data keys for credential storage; api, orchestrator and worker-cron hold it. `MERGECREW_STEP_CREDENTIAL_KEY` (32+ characters) signs and verifies [step credentials](../02-architecture/11-security.md#step-credentials); orchestrator and api hold it. `SKILL_SIGNING_KEY` (32+ characters, different from the step key) keys the runner's policy engine for high-impact skills; a production runner without it refuses them. `RUNNER_AGENT_OPS_SIGNING_KEY` (optional) signs sandbox ops for runner agents.
- **Runner sandbox.** `RUNNER_SANDBOX` (default `docker`; `process` is refused in production unless `MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1`), `RUNNER_DEFAULT_IMAGE`, `RUNNER_SANDBOX_IMAGE_REGISTRIES`, the operator ceilings (`RUNNER_SANDBOX_MAX_*`, `RUNNER_WORK_MIN_FREE_DISK`), `RUNNER_EGRESS_NETWORK` / `RUNNER_DNS_RESOLVER`, and `DOCKER_GID` (the Docker socket's group, for `docker-proxy`). See [runner images](22-runner-images.md) and [runner isolation](../02-architecture/13-runner-isolation.md).
- **Images.** `MERGECREW_TAG` names the image tag `docker-compose.prod.yml` builds and runs; it has no default there. `RUNNER_IMAGE_VARIANT=slim` picks the smaller runner image.
- **Observability.** `LOG_LEVEL`, `METRICS_TOKEN`, opt-in `MERGECREW_TELEMETRY_URL`. Optional.

There are no env-specific code branches; environment shape comes entirely from these variables.

## Self-hosted deployment

Mergecrew has no managed offering. To run it for a team:

- Provision Postgres 18 (16 and 17 also work) with the `pgvector`, `uuid-ossp`, and `pgcrypto` extensions enabled. RLS is applied via the migrations and the bootstrap SQL in `infra/sql`.
- Provision Redis 7 (TLS recommended; AUTH on; not internet-exposed).
- Provision an S3-compatible bucket for transcripts (`TRANSCRIPT_S3_BUCKET`). Any region works; setting `S3_ENDPOINT_URL` (MinIO / LocalStack) switches to path-style URLs.
- Build and run the service Dockerfiles in `infra/docker/`:
  - `Dockerfile.api` (its `migrate` target builds the separate migrate image: the Prisma CLI, schema and migrations, which the api image leaves out)
  - `Dockerfile.orchestrator`
  - `Dockerfile.runner` (default target is the full image; `--target runtime-slim` is a smaller variant for container sandbox drivers, see [runner images](22-runner-images.md#runner-supervisor-image-full-vs-slim))
  - `Dockerfile.worker-cron`
  - `Dockerfile.web`
- Inject the env vars listed above. Set `JWT_SECRET`, `NEXTAUTH_SECRET`, `KMS_MASTER_KEY`, `BFF_TRUST_TOKEN`, `SKILL_SIGNING_KEY`, `MERGECREW_STEP_CREDENTIAL_KEY` and `REDIS_PASSWORD` to fresh random values before exposing the API publicly. `scripts/check-prod-env.sh` checks the production set; [VM deploy](19-vm-deploy.md#required-environment) lists it.

The api, orchestrator, and worker-cron services are stateless across restarts. The runner holds a per-run git workspace on local disk (`/var/mergecrew/work`) and per-project caches (`/var/mergecrew/cache`); size the host's storage to fit the largest tenant repo plus a few concurrent steps, plus the sandbox images. `RUNNER_CONCURRENCY` (default `4`) controls how many agent steps a single runner consumes at once.

## Reference deployment (AWS Terraform sketch)

`infra/aws/` contains a starter Terraform sketch documenting a target AWS shape (ECS Fargate + RDS Aurora Postgres + ElastiCache Redis + S3 + KMS + ALB + Route 53). It is **not yet wired up** — see `infra/aws/README.md`. Community contributions to harden it (or to add equivalents for other clouds) are welcome.

## Process model

| Service | Scaling signal | Notes |
|---|---|---|
| `web` | request count | Stateless. Next.js can run on Node or Edge; routes that touch the API need Node. |
| `api` | request count | Stateless. NestJS HTTP + SSE. |
| `orchestrator` | BullMQ depth on `run.due`, `orchestrator.dispatch`, etc. | Stateless across restarts; state lives in Postgres. Multiple replicas are safe — BullMQ guarantees per-job exclusivity. |
| `runner`       | BullMQ depth on `runner.step.instance`                   | Holds the LLM client and per-run git workspace. Receives the current step's BYOK keys from the API; holds no KMS key.   |
| `worker-cron`  | n/a                                                      | Tiny scanner; one replica is fine. Polls every `WORKER_CRON_TICK_MS` (default 60s).                                     |

## Observability

- Service logs go to stdout via `pino`; switch the transport with `LOG_LEVEL` and `NODE_ENV` (`pino-pretty` in dev).
- OpenTelemetry exporter is wired through `OTEL_EXPORTER_OTLP_ENDPOINT` when set.
- LangChain callbacks make per-call tracing easy to drop in (e.g., Langfuse) without code changes.
- The `timeline_events` table is the canonical event store; SSE clients consume it in near-real-time via Redis pubsub.
