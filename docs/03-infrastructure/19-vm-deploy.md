# Single-VM deploy (manual)

How to run Mergecrew on a single production VM when you don't want a Kubernetes cluster or a managed PaaS. Deploys are **manual and run on the host**: pull the commit you want, then run `scripts/deploy.sh`, which builds the images on the VM with `docker-compose.prod.yml`, applies migrations and restarts the stack. No CI workflow has access to the host.

For the application-level deploy patterns (Vercel, ECS, Fly, etc. — i.e. how Mergecrew deploys *user* code), see the [deploy-target cookbook](06-deploy-targets-cookbook.md). This page is about deploying Mergecrew itself.

## When to use this

Pick this shape if your production setup is:

- One VM (EC2, Hetzner, DO droplet, bare metal) running Docker.
- Host-installed Postgres (or a managed Postgres reachable from the VM).
- A host-installed reverse proxy (Caddy / nginx / Traefik) fronting `web:3000` and `api:4000` on `127.0.0.1`.
- Single replica per service is acceptable.

If you want HA, autoscaling, or multi-region, use the Helm chart at `infra/helm/mergecrew/` instead.

## How a deploy works

```
operator (SSH on the VM)
  git fetch && git checkout <commit>
  ./scripts/deploy.sh
    1. scripts/check-prod-env.sh        role split + compose config; aborts before any change
    1b. disk guard                      trims the build cache; aborts below DEPLOY_MIN_FREE_GB
    2. docker compose build             images built from infra/docker/Dockerfile.* (incl. migrate)
    3. migrate (compose profile)        prisma migrate deploy as the migrator role
    4. docker compose up -d --wait      fails if a service doesn't turn healthy
```

`migrate` is a one-shot service under the `migrate` compose profile. Its image is the api Dockerfile's `migrate` target (`ghcr.io/mergecrew/api:<tag>-migrate`): the Prisma CLI, the schema and the migrations, which the api image itself leaves out. It runs `prisma migrate deploy` and exits; `scripts/deploy.sh` builds it with `docker compose --profile migrate build`. Profiles mean it doesn't run when the regular `up -d` brings the stack up; it only runs when explicitly invoked with `--profile migrate`. Running it before `up -d` guarantees the schema is current before the app processes touch it. It is the only service that receives `DATABASE_MIGRATE_URL`: `prisma.config.ts` prefers that URL, and the compose file also sets the container's `DATABASE_URL` to it, so migrations always run as `mergecrew_migrator` and never as the runtime app role (#895).

## First-time setup

### 1. Clone the repo on the VM

One-time on the VM, as the user that runs Docker (any path works; `/srv/mergecrew` is used below):

```sh
git clone https://github.com/<your-org>/mergecrew /srv/mergecrew
cd /srv/mergecrew
cp .env.example .env
$EDITOR .env  # fill in the three DATABASE_* URLs, KMS_MASTER_KEY, GitHub App secrets, etc.
chmod 600 .env
./scripts/check-prod-env.sh   # validates the DB role split, SKILL_SIGNING_KEY and the compose config
```

The first deploy runs prisma migrations. You don't need to run them by hand.

**Slim runner image (optional).** If the VM runs `RUNNER_SANDBOX=docker`, the runner doesn't need the build toolchain in its own image. Add `RUNNER_IMAGE_VARIANT=slim` to the VM's `.env`; the next deploy builds and runs the `-slim` runner. Details and caveats: [Runner supervisor image: full vs slim](22-runner-images.md#runner-supervisor-image-full-vs-slim).

<a id="6a-provision-postgres-roles-host-installed-postgresql"></a>

### 2. Provision Postgres roles (host-installed PostgreSQL)

The stack uses three database roles; see [`infra/sql/README.md`](../../infra/sql/README.md). As the Postgres superuser on the VM:

```sh
sudo -u postgres psql -f infra/sql/native-bootstrap.sql
sudo -u postgres psql -c '\password mergecrew_migrator'
sudo -u postgres psql -c '\password mergecrew_app'
sudo -u postgres psql -c '\password mergecrew_system'
```

Then allow the docker bridge in `pg_hba.conf` (and add the bridge gateway, e.g. `172.17.0.1`, to `listen_addresses`), and `sudo systemctl reload postgresql`:

```
# TYPE  DATABASE   USER                                               ADDRESS        METHOD
host    mergecrew  mergecrew_app,mergecrew_system,mergecrew_migrator  172.16.0.0/12  scram-sha-256
```

`.env` then carries:

```sh
DATABASE_URL=postgresql://mergecrew_app:<pw>@host.docker.internal:5432/mergecrew?schema=public
DATABASE_SYSTEM_URL=postgresql://mergecrew_system:<pw>@host.docker.internal:5432/mergecrew?schema=public
DATABASE_MIGRATE_URL=postgresql://mergecrew_migrator:<pw>@host.docker.internal:5432/mergecrew?schema=public
```

<a id="6b-environment-layout"></a>

### 3. Environment layout

Keep the single `.env` next to `docker-compose.prod.yml`. No service uses `env_file:` any more. Compose reads `.env` for interpolation, and each service declares an allowlist under `environment:`, so a container only receives the variables its code reads:

| Service        | Gets                                                                                                                                                                                                                                                                                                                                                                                                                                             | Never gets                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web`          | `NEXTAUTH_*`/`AUTH_*`, OAuth client id/secret (GitHub App client, Google), `BFF_TRUST_TOKEN`, `WEB_BASE_URL`, `MERGECREW_PUBLIC_API_BASE_URL`, `MERGECREW_ALLOW_INSECURE_DEFAULTS`, dev-login + demo flags                                                                                                                                                                                                                                       | any `DATABASE_*`, `KMS_MASTER_KEY`, `GITHUB_APP_PRIVATE_KEY*`, `AWS_*`, `VERCEL_TOKEN` and other deploy tokens, `JWT_SECRET`, webhook secrets, `METRICS_TOKEN` |
| `api`          | `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `REDIS_URL`, `KMS_MASTER_KEY`, GitHub App (incl. webhook secret, `GITHUB_APP_INSTALL_REDIRECT_URI`), email, `JWT_SECRET`, `BFF_TRUST_TOKEN`, `METRICS_TOKEN`, `MERGECREW_INTERNAL_TOKEN`, `RUNNER_AGENT_OPS_SIGNING_KEY` (optional), org trust (`MERGECREW_TRUSTED_ORG_IDS`, `MERGECREW_OWNER_ORG_ID`), Slack/Sentry/Linear webhook secrets, safe-fetch egress flags, `MERGECREW_ALLOW_INSECURE_DEFAULTS` | `DATABASE_MIGRATE_URL`, AWS, deploy tokens, `SKILL_SIGNING_KEY`                                                                                                |
| `orchestrator` | `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `REDIS_URL`, `KMS_MASTER_KEY`, GitHub App, email, `JWT_SECRET`, `SLACK_BOT_TOKEN`, org trust, safe-fetch egress flags, tuning knobs                                                                                                                                                                                                                                                                       | `DATABASE_MIGRATE_URL`, AWS, deploy tokens                                                                                                                     |
| `runner`       | `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `REDIS_URL`, `KMS_MASTER_KEY`, GitHub App, email, AWS, deploy tokens (`VERCEL_TOKEN`, ...), `MERGECREW_INTERNAL_TOKEN`, `SKILL_SIGNING_KEY` (required), `MERGECREW_ENABLE_DEVCONTAINER_BUILD`, `MERGECREW_ENV`, safe-fetch egress flags, transcripts, `RUNNER_*`                                                                                                                                          | `DATABASE_MIGRATE_URL`, `JWT_SECRET`, `BFF_TRUST_TOKEN`, `NEXTAUTH_*`, webhook secrets                                                                         |
| `worker-cron`  | `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `REDIS_URL`, `KMS_MASTER_KEY` (in-process evals), safe-fetch egress flags, cron knobs                                                                                                                                                                                                                                                                                                                     | `DATABASE_MIGRATE_URL`, GitHub App, AWS, deploy tokens                                                                                                         |
| `migrate`      | `DATABASE_MIGRATE_URL` (also as `DATABASE_URL`), `NODE_ENV`                                                                                                                                                                                                                                                                                                                                                                                      | everything else                                                                                                                                                |

`NODE_ENV` defaults to `production` in this file. A variable that is not in a service's list does not reach that container, even if it is in `.env`. When the code starts reading a new variable, add it to the service's list in `docker-compose.prod.yml`. Inspect what each container will get with:

```sh
docker compose -f docker-compose.prod.yml config            # resolved env per service
docker inspect mergecrew-web --format '{{range .Config.Env}}{{println .}}{{end}}'
```

Every service also has a `/healthz` healthcheck (api `:4000`, web `:3000`, orchestrator `:9090`, runner `:9091`, worker-cron `:9092`), `web` waits for a healthy `api`, and container logs rotate at 10 MB x 5 files (`json-file`). `scripts/deploy.sh` uses `up -d --wait`, so a deploy fails if a service does not become healthy within `DEPLOY_WAIT_TIMEOUT` seconds (default 180).

### 3a. Redis password and network

Redis requires a password and runs on its own internal-only network (`redis`), which `api`, `orchestrator`, `runner` and `worker-cron` join and `web` does not. Set both values in `.env`, with a URL-safe password:

```sh
REDIS_PASSWORD=$(openssl rand -hex 32)
REDIS_URL=redis://:${REDIS_PASSWORD}@redis:6379
```

(Write the expanded values into `.env`; it is not a shell script.) `docker compose` refuses to start without `REDIS_PASSWORD`, and `scripts/check-prod-env.sh` checks that `REDIS_URL` carries it. Existing Redis data is kept; on an upgrade, recreate the whole stack in one `up -d` so every service picks up the new URL together.

<a id="6c-upgrading-an-existing-deployment-to-the-role-split"></a>

### 4. Upgrading an existing deployment to the role split

Deployments created before this layout ran system queries as the migrator, and every container received the whole `.env`. Do this on the VM **before** the first deploy that includes the change. `scripts/deploy.sh` runs `scripts/check-prod-env.sh` first and stops without touching the running stack when the steps below are missing.

1. Fetch the bootstrap script without changing the running checkout, then create the system role and its grants (idempotent; existing roles, data and passwords are kept):

   ```sh
   cd /srv/mergecrew && git fetch origin
   git show origin/main:infra/sql/native-bootstrap.sql > /tmp/mergecrew-bootstrap.sql   # or the PR branch before merge
   sudo -u postgres psql -f /tmp/mergecrew-bootstrap.sql
   sudo -u postgres psql -c '\password mergecrew_system'
   ```

   Check the report it prints: no role is superuser, only `mergecrew_migrator` owns tables. The bootstrap also revokes `CONNECT` on the `mergecrew` database from `PUBLIC`. If anything other than the three Mergecrew roles or a superuser connects to it (a backup or monitoring role, say), `GRANT CONNECT` to that role again.
2. Add `mergecrew_system` to the `pg_hba.conf` line for the docker bridge (see step 2) and reload Postgres.
3. Add `DATABASE_SYSTEM_URL=postgresql://mergecrew_system:<pw>@host.docker.internal:5432/mergecrew?schema=public` to `.env`. Make sure `DATABASE_URL` is the `mergecrew_app` role and `DATABASE_MIGRATE_URL` is the migrator. Keep `NODE_ENV=production`. Also set `SKILL_SIGNING_KEY` (32+ bytes, `openssl rand -hex 32`): the preflight requires it, and without it the runner refuses high-impact skills in production. `MERGECREW_OWNER_ORG_ID` / `MERGECREW_TRUSTED_ORG_IDS` replace the old `*_SLUG` trust variables.
4. Nothing to split. Keep the single `.env`. The new compose file passes each service only its allowlisted variables. If you had custom variables in `.env` that a service needs, check that they appear in that service's `environment:` list.
5. Run `./scripts/check-prod-env.sh`, then deploy (`./scripts/deploy.sh`, see [Deploying](#deploying)). The `migrate` step applies `20261126210000_eval_rls_and_system_role` as the migrator.
6. Verify:

   ```sh
   docker inspect mergecrew-web --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E 'KMS|PRIVATE_KEY|DATABASE|AWS_|VERCEL' || echo "web: clean"
   for c in api orchestrator runner worker-cron web; do docker inspect mergecrew-$c --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -q DATABASE_MIGRATE_URL && echo "LEAK: $c"; done
   sudo -u postgres psql -d mergecrew -c "select usename, count(*) from pg_stat_activity where datname = 'mergecrew' group by 1"
   # expect mergecrew_app + mergecrew_system; mergecrew_migrator only while migrate runs
   ```

7. Optional: rotate the `mergecrew_migrator` password (`\password mergecrew_migrator`, then update `.env`). Until now it was visible to every container.

## Deploying

On the VM:

```sh
cd /srv/mergecrew
git fetch origin
git checkout <commit>          # usually origin/main
./scripts/deploy.sh
```

`scripts/deploy.sh` is idempotent, so re-run it after an `.env` change or a certificate renewal too. Check the result:

```sh
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f --tail=50
```

### Rolling back

Check out the previous good commit and deploy again:

```sh
git checkout <previous-good-sha>
./scripts/deploy.sh
```

Postgres migrations are forward-only, so a rollback only works if the previous version is schema-compatible with the current DB. For breaking migrations, restore the DB from backup first (see [`16-self-host-runbook.md`](16-self-host-runbook.md#backup-postgres)).

### Disk space

`scripts/deploy.sh` caps the BuildKit cache at `DEPLOY_BUILD_CACHE_MAX` (default `5gb`) before and after building, drops dangling images, and stops before building, with the running stack untouched, when Docker's data directory has less than `DEPLOY_MIN_FREE_GB` free (default 10 GB; `0` disables the check). Both variables are read from the shell, not from `.env`.

Builds on the VM can still leave old images behind. Reclaim them now and then (not during a deploy):

```sh
docker image prune -f
docker builder prune -f
```

## Troubleshooting

### Migrations fail mid-deploy

The `migrate` service has its own logs:

```sh
docker compose -f docker-compose.prod.yml --profile migrate logs migrate
```

Most commonly: `DATABASE_MIGRATE_URL` doesn't reach Postgres from inside the container. The compose file maps `host.docker.internal` to the host gateway via `extra_hosts`, so a host-installed Postgres at `127.0.0.1:5432` is reachable as `host.docker.internal:5432` from inside containers. Make sure the `.env` URLs use `host.docker.internal`, not `localhost`, and that `pg_hba.conf` allows the role from the docker bridge (step 2).

`permission denied for schema public` means migrations ran as a role without `CREATE`, usually because `DATABASE_MIGRATE_URL` is unset or points at `mergecrew_app`. `must be owner of table ...` means a table is not owned by `mergecrew_migrator`. Fix ownership as the superuser (`ALTER TABLE ... OWNER TO mergecrew_migrator`) and re-run.

### Services crash with `DATABASE_SYSTEM_URL is required in production`

The system role URL is missing from `.env` (or empty). Follow [step 4](#4-upgrading-an-existing-deployment-to-the-role-split). Services never fall back to the migrator URL.

## Relationship to other deploy paths

| File | Purpose | Status |
|---|---|---|
| `scripts/deploy.sh` | Manual deploy on the VM (build on the host) | Active |
| `docker-compose.prod.yml` | Service definitions for the VM | Active |
| `.github/workflows/deploy-services.yml` | ECS/ECR path | Dormant; gated by `vars.ECS_DEPLOY_ENABLED`. For operators using AWS ECS instead of a single VM |
| `.github/workflows/deploy-web.yml` | Vercel deploy of `apps/web` | Dormant; gated by `vars.VERCEL_DEPLOY_ENABLED`. Optional split — web on Vercel, backend services on the VM |
| `infra/helm/mergecrew/` | Helm chart for Kubernetes | Independent path; not exercised by these workflows |

If you'd rather host `web` on Vercel and keep the backend services on the VM, point your domain at Vercel and ignore the VM's `web` container (or remove it from the compose file).

## Related

- [Operator runbook](05-operator-runbook.md) — application failure modes (stuck step, budget exhaustion).
- [Self-host runbook](16-self-host-runbook.md) — infrastructure failure modes (DB unreachable, KMS rotation, OOM).
- [Deploy-target cookbook](06-deploy-targets-cookbook.md) — how Mergecrew deploys *user* applications (different concern).
