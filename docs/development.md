# Development

This page is for hacking on Mergecrew itself. You run Postgres and Redis in Docker and the apps on your machine with hot reload. If you only want to try Mergecrew, [Getting started](getting-started.md) is quicker.

## What you need

| Tool              | Why                                                          | Install                                                   |
| ----------------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| Node 26 or newer  | Runs every app                                               | `nvm install 26`                                          |
| pnpm 11           | Package manager                                              | `npm install -g pnpm@11`                                  |
| Docker            | Postgres, Redis, LocalStack, and the runner's step sandboxes | Docker Desktop, or Docker Engine on Linux                 |
| Ollama (optional) | A local model, so you don't need an API key                  | `brew install ollama` or [ollama.com](https://ollama.com) |

`package.json` pins the exact pnpm version in `packageManager`, and pnpm 11 switches to it for you. Node 25 and newer no longer ship Corepack, so install pnpm with npm.

## Set up the code

```bash
git clone https://github.com/mergecrew/mergecrew.git
cd mergecrew
cp .env.example .env
pnpm install
```

`.env.example` ships safe defaults, so dev auto-login is off. Turn it on in `.env`:

```env
MERGECREW_DEV_AUTO_LOGIN=true
```

Now you're signed in as the demo user without setting up OAuth. The API and web refuse to start with this on when `NODE_ENV=production`.

## Start Postgres and Redis

```bash
pnpm compose:up
```

This starts three containers from `docker-compose.yml`:

- `mergecrew-postgres`: Postgres 18 with pgvector. Its init script creates the `mergecrew` database, the `mergecrew_app`, `mergecrew_system` and `mergecrew_migrator` roles, and the `vector`, `uuid-ossp` and `pgcrypto` extensions.
- `mergecrew-redis`: Redis, for queues and pub/sub.
- `mergecrew-localstack`: LocalStack with S3 and KMS. You only need it if you point the transcript store at S3.

Stop them with `pnpm compose:down`. Add `-v` to `docker compose down` to delete their data too.

## Create the schema and demo data

```bash
pnpm db:migrate
pnpm db:seed
```

The seed is safe to run again. It creates:

- The model price table
- **Demo Org** (slug `demo`), with a fixed id
- The user `demo@mergecrew.local`, as the org's owner
- **Demo SaaS** (`demo-saas`), a read-only project with one finished planner → coder → reviewer run, its changeset and timeline

The `pnpm db:*` scripts and `pnpm dev` load `.env` for you. If you call `prisma` yourself, prefix it with `pnpm exec dotenv -e .env --` so it sees the connection URLs.

## Let the demo org run work

Runs need a runner. Only orgs the deployment trusts may use the built-in runner, and `.env.example` trusts none. To let the demo org use it, set its fixed id in `.env` and seed again:

```env
MERGECREW_OWNER_ORG_ID=00000000-0000-4000-8000-00000000de01
```

The built-in runner runs each step's commands in its own Docker container (`RUNNER_SANDBOX=docker`). For faster local hacking, you can set `RUNNER_SANDBOX=process` instead. That runs commands straight on your machine, with no isolation, so use it only with code you trust. [Runners](runners.md) covers the other options.

### Sandbox egress

Docker sandboxes have no network, so `npm ci` and friends fail in them. To let them reach package registries the way production does, start the egress proxy and point the runner at it:

```bash
echo "RUNNER_EGRESS_PROXY_SECRET=$(openssl rand -hex 32)" >> .env
echo "RUNNER_SANDBOX_NETWORK=mergecrew-sandbox" >> .env
docker compose --profile egress up -d runner-egress-proxy
```

Restart `pnpm dev`. The runner logs `sandbox egress: through the egress proxy`, and `docker logs -f mergecrew-runner-egress-proxy` shows each request. How it works: [Runners](runners.md#network-egress).

## Add a model

No LLM provider is registered out of the box. The free path is a local Ollama:

```bash
ollama serve &              # or: brew services start ollama
ollama pull qwen3:4b        # about 2.5 GB, supports tool use
```

Then add it in the app: **Org settings → LLM → Providers**, kind Ollama, endpoint `http://localhost:11434`. The org's first provider also gets a default profile. Or run `pnpm bootstrap`, which migrates, seeds and registers Ollama with a default profile for the demo org.

A local model is much slower than a hosted one. To use Anthropic, OpenAI or AWS Bedrock, see [LLM providers](llm-providers.md). Keys are encrypted at rest with `KMS_MASTER_KEY`.

## Run the apps

```bash
pnpm dev
```

Turbo starts every app that has a `dev` script, in watch mode: `api`, `orchestrator`, `runner`, `worker-cron` and `web`, plus `runner-agent`, `runner-dns` and `runner-egress-proxy`. You don't need those last three for everyday work. `runner-agent` logs a config error without a token, and `runner-dns` wants UDP port 53. To start only what you need, pass filters:

```bash
pnpm dev --filter=@mergecrew/api --filter=@mergecrew/orchestrator \
  --filter=@mergecrew/runner --filter=@mergecrew/worker-cron --filter=@mergecrew/web
```

Open <http://localhost:3000>. You're signed in as the demo user.

## Ports

| Service            | Address                            | Notes                                           |
| ------------------ | ---------------------------------- | ----------------------------------------------- |
| Web                | <http://localhost:3000>            | Next.js                                         |
| API                | <http://localhost:4000>            | HTTP and server-sent events                     |
| API reference      | <http://localhost:4000/v1/openapi> | JSON at `/v1/openapi.json`                      |
| Postgres           | `localhost:5432`                   | user, password and database are all `mergecrew` |
| Redis              | `localhost:6379`                   |                                                 |
| LocalStack         | `localhost:4566`                   | S3 and KMS                                      |
| Ollama             | `localhost:11434`                  | Only if you run it                              |
| Health and metrics | `9090`, `9091`, `9092`             | orchestrator, runner, worker-cron               |

## Sign in

**Dev auto-login** is the easy path. With `MERGECREW_DEV_AUTO_LOGIN=true`, every visitor is signed in as `MERGECREW_DEV_USER_EMAIL` (default `demo@mergecrew.local`). The web app and API trust each other through `BFF_TRUST_TOKEN`.

**GitHub or Google sign-in** works locally too:

1. Set `MERGECREW_DEV_AUTO_LOGIN=false`.
2. For GitHub, reuse the GitHub App from [Connect a repo](connect-repo.md). Under **Identifying and authorizing users**, set the callback URL to `http://localhost:3000/api/auth/callback/github`, and give the App the account permission "Email addresses: read-only". Fill in `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET`.
3. For Google, create an OAuth client with the callback `http://localhost:3000/api/auth/callback/google`. Fill in `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`.
4. Restart the web app.

Email sign-in links also work. Without `SMTP_URL` or `RESEND_API_KEY`, emails are printed to the API's console instead of sent.

To call the API from scripts, create a key under **Org settings → API keys** and send it as a bearer token.

## Common scripts

| Command                                        | What it does                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `pnpm compose:up` / `pnpm compose:down`        | Start or stop Postgres, Redis and LocalStack                                  |
| `pnpm db:migrate`                              | Apply database migrations                                                     |
| `pnpm db:seed`                                 | Create the demo org, user and project                                         |
| `pnpm db:generate`                             | Regenerate the Prisma client                                                  |
| `pnpm local:reset`                             | Delete the Docker volumes, start fresh, migrate and seed                      |
| `pnpm bootstrap`                               | Create `.env` if missing, migrate, seed and register a local Ollama           |
| `pnpm dev`                                     | Run the apps in watch mode                                                    |
| `pnpm build`                                   | Build every package and app                                                   |
| `pnpm typecheck`                               | Type-check the workspace                                                      |
| `pnpm test`                                    | Run the tests                                                                 |
| `pnpm lint`                                    | ESLint over the whole repo                                                    |
| `pnpm format:changed`                          | Check Prettier on the lines your branch changes (`--write` fixes them)        |
| `pnpm lint:env-example`                        | Check that `.env.example` documents every variable the code reads             |
| `pnpm lint:no-raw-sql`                         | Check that raw SQL stays in `packages/db`, where tenant isolation is applied  |
| `pnpm compose:full` / `pnpm compose:full:down` | Start or stop the all-in-Docker trial stack                                   |
| `pnpm e2e:local`                               | Run the full loop with stub agents against the trial stack, then tear it down |
| `pnpm screenshots`                             | Capture UI screenshots into `docs/assets/screenshots/`                        |

## Test and check your change

Before you open a pull request, run:

```bash
pnpm typecheck
pnpm build
pnpm test
pnpm lint
pnpm format:changed
```

To test one package, filter it: `pnpm --filter @mergecrew/runner test`.

Suites that need Postgres or Redis are skipped unless `DATABASE_URL` and `REDIS_URL` are set. `pnpm test` doesn't load `.env`, so export them first or prefix the command with `pnpm exec dotenv -e .env --`.

Don't run `pnpm format` on a feature branch. It reformats hundreds of files. [CONTRIBUTING.md](../CONTRIBUTING.md) has the full pull request checklist.

## Take screenshots

`pnpm screenshots` opens each page of a running app in headless Chromium and saves light and dark captures to `docs/assets/screenshots/`. Install the browser once with `pnpm exec playwright install chromium`. Options go after `--`, for example `pnpm screenshots -- --routes 06-timeline --theme light`. The pages it captures are listed in [`scripts/screenshots/routes.ts`](../scripts/screenshots/routes.ts).

## Find your way around the repo

```text
apps/
  api/                  NestJS HTTP API and server-sent events (port 4000)
  web/                  Next.js web app (port 3000)
  orchestrator/         Run engine on BullMQ queues
  runner/               Runs agent steps and their sandboxes
  worker-cron/          Starts scheduled runs
  runner-agent/         Bring-your-own runner container
  docker-policy-proxy/  Checks sandbox container requests against policy
  runner-dns/           Allowlisting DNS resolver (deprecated egress network only)
  runner-egress-proxy/  The sandboxes' only way out: allowlisting HTTP(S) proxy
  eval-runner/, e2e-loop/, dogfood-smoke/   Eval CLI and end-to-end tests
packages/
  domain/               Shared types and rules
  db/                   Prisma schema, migrations, seed
  llm/                  Provider factory and model routing
  agent-runtime/        The agent loop (LangGraph)
  agent-graph/          Multi-agent graphs (planner → coder → reviewer)
  skills/               Skill SDK and stock skills
  config-yaml/          mergecrew.yaml parser
  adapters-*/           VCS, deploy, issue tracker and comms adapters
  sandbox-driver/       Sandbox drivers (Docker, Kubernetes, Fargate, process)
  eventlog/             Timeline events
  transcript-store/     Agent transcript storage (S3 or files)
  inception/            Detects a repo's stack and drafts its mergecrew.yaml
  sdk-ts/               TypeScript SDK for the API
  eval-fixtures/, net/, telemetry/   Eval cases, outbound URL checks, opt-in telemetry
infra/                  Dockerfiles, SQL init, Helm, Kubernetes, Terraform
docs/                   These docs
```

[Architecture](internals/architecture.md) explains how the pieces fit together.

If something doesn't work, see [Troubleshooting](troubleshooting.md).

## Upgrading the local Postgres to 18

The compose files run Postgres 18. Its image keeps the cluster in a per-version directory, so the volume mounts at `/var/lib/postgresql` and has a new name: `postgresql_data` instead of `postgres_data`. If your checkout ran Postgres 16 before, that data stays in the old volume. Nothing upgrades or deletes it, and the first `pnpm compose:up` starts an empty Postgres 18.

If you don't need the old data, run `pnpm db:migrate && pnpm db:seed` and you're done.

To keep it, dump the old volume and restore into the new one. Compose prefixes volume names with the project name, which is the checkout's directory name unless `COMPOSE_PROJECT_NAME` says otherwise. `docker volume ls | grep postgres` shows both volumes. The commands below assume the checkout is in a directory called `mergecrew`.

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

Once the restored data looks right, delete the old volume with `docker volume rm mergecrew_postgres_data`.

The trial stack in `docker-compose.full.yml` works the same way. Use `-f docker-compose.full.yml` with `docker compose down` and `docker compose up -d postgres`, and run its `migrate` service instead of `pnpm db:migrate`.

A Postgres 16 installed on the host is upgraded with your distribution's tools (`pg_upgradecluster` on Ubuntu and Debian, or `pg_upgrade`), after a backup. See [Self-hosting](self-hosting.md).
