# Self-hosted runner (runner agent)

Mergecrew's agents edit code, run your tests and open pull requests inside a sandbox. On a hosted Mergecrew, **new organizations bring their own runner**: a single container, `ghcr.io/mergecrew/runner-agent`, that you run on any machine with Docker and outbound HTTPS (a laptop, a VM in any cloud, a home server, an existing CI box). Until a runner is connected, runs can't start; the setup wizard and the project status say so.

The runner pulls work from Mergecrew over HTTPS. Mergecrew never opens a connection to your machine, and your code is checked out and built there, not on Mergecrew's machines.

Other places to run steps, chosen on the same **Runner profile** page:

- **AWS Fargate in your account**: see [35-runner-fargate-byo.md](35-runner-fargate-byo.md).
- **GitHub Actions in your repo**: see [36-runner-github-actions.md](36-runner-github-actions.md).
- **Built-in runner**: only for organizations a self-hosted deployment has enabled it for. See [16-self-host-runbook.md § Trust an org](16-self-host-runbook.md#trusted-orgs).

Design background: [ADR-0002](../adrs/0002-per-org-runner-profile.md) (per-org runner profile), [ADR-0003](../adrs/0003-runner-agent-long-poll.md) (transport), [ADR-0004](../adrs/0004-runner-agent-token-storage.md) (token storage), [ADR-0005](../adrs/0005-per-profile-queues.md) (queues) and [ADR-0009](../adrs/0009-byo-agent-as-remote-sandbox-driver.md) (the runner as the step's sandbox). [Runner isolation](../02-architecture/13-runner-isolation.md#bring-your-own-runners) shows where the agent fits.

**What the runner holds.** Its agent token, and while it runs a step, that step's ops-signing key. It never receives database access, the deployment's encryption key, LLM provider keys or the GitHub App private key: the agent loop and every model call stay on the deployment, and the runner only executes the sandbox operations it is sent.

## Requirements

- Docker on a 64-bit Linux or macOS host. The image is published for **linux/amd64** and **linux/arm64** (Intel/AMD servers, Apple silicon, Graviton, Raspberry Pi 4/5 with a 64-bit OS).
- Outbound HTTPS to your Mergecrew URL. No inbound ports.
- Size it like a CI machine for your repo: enough CPU, memory and disk for a checkout, its dependencies and its tests, per concurrent run.

## Connect a runner

1. **Pick the profile.** Org **Settings → Runner profile**, choose **Your own runner (self-hosted)** and **Save**. (The setup wizard's runner step links there.)
2. **Issue a token.** Org **Settings → Agent tokens → Enrol agent**. Give the runner a name you'll recognize (e.g. `build-box-1`) and click **Issue token**. The page shows the full `docker run` command with the token filled in, **once**: copy it now.
3. **Start the runner** on your machine with that command. It looks like this:

```sh
docker run -d --restart unless-stopped \
  --name mergecrew-runner \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/mergecrew/runner-agent:latest \
    --token mca_<org>_<secret> \
    --api-url https://<your-mergecrew-url> \
    --name build-box-1 \
    --driver docker \
    --concurrency 2
```

Within about 30 seconds the runner logs `agent online`, shows up with an **online** badge on the Runner profile and Agent tokens pages, and the wizard's runner step completes. Runs for every project in the org can now start.

### Docker Compose

Keep the token out of shell history with an `.env` file next to this `compose.yaml`:

```yaml
# compose.yaml
services:
  mergecrew-runner:
    image: ghcr.io/mergecrew/runner-agent:latest
    restart: unless-stopped
    environment:
      MERGECREW_AGENT_TOKEN: ${MERGECREW_AGENT_TOKEN} # from Settings → Agent tokens
      MERGECREW_API_URL: https://<your-mergecrew-url>
      MERGECREW_AGENT_NAME: build-box-1
      MERGECREW_AGENT_DRIVER: docker
      MERGECREW_AGENT_CONCURRENCY: '2'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
```

```sh
echo 'MERGECREW_AGENT_TOKEN=mca_<org>_<secret>' > .env
docker compose up -d
docker compose logs -f mergecrew-runner
```

### systemd

```ini
[Unit]
Description=Mergecrew runner
After=docker.service
Requires=docker.service

[Service]
EnvironmentFile=/etc/mergecrew-runner.env
ExecStart=/usr/bin/docker run --rm \
  --name mergecrew-runner \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e MERGECREW_AGENT_TOKEN \
  -e MERGECREW_API_URL \
  ghcr.io/mergecrew/runner-agent:latest
ExecStop=/usr/bin/docker stop mergecrew-runner
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

`/etc/mergecrew-runner.env` holds `MERGECREW_AGENT_TOKEN=…` and `MERGECREW_API_URL=…` (mode `0600`).

## The image

- `ghcr.io/mergecrew/runner-agent:latest` follows the main branch; `:sha-<7>` pins a build, and `runner-agent-v<semver>` release tags publish `:<semver>`.
- One multi-arch manifest: Docker pulls the right architecture automatically.
- `docker run --rm ghcr.io/mergecrew/runner-agent:latest --help` prints the flags below. `--dry-run` prints the resolved config and exits, which is a quick way to check a token and URL are being read.

## Configuration

| Flag            | Env                                                | Default    | Notes                                                                     |
| --------------- | -------------------------------------------------- | ---------- | ------------------------------------------------------------------------- |
| `--token`       | `MERGECREW_AGENT_TOKEN` / `MERGECREW_AGENT_TOKENS` | _required_ | Issued on **Settings → Agent tokens**. Repeat `--token` for several orgs. |
| `--api-url`     | `MERGECREW_API_URL`                                | _required_ | Your Mergecrew URL, as shown in the command on the Agent tokens page.     |
| `--name`        | `MERGECREW_AGENT_NAME`                             | `hostname` | Display name in the org settings.                                         |
| `--driver`      | `MERGECREW_AGENT_DRIVER`                           | `docker`   | `docker` (a container per run) or `process` (no isolation).               |
| `--concurrency` | `MERGECREW_AGENT_CONCURRENCY`                      | `1`        | Parallel jobs per token; total in flight = `concurrency × tokens`.        |
| `--dry-run`     | `MERGECREW_AGENT_DRY_RUN`                          | `0`        | Print the config and exit.                                                |

**Drivers.** `docker` runs each step in its own container through the mounted Docker socket; this is the default and the one to use. `process` runs steps directly on the host with no isolation: only for a disposable machine you trust with the code it builds. Mounting the Docker socket gives the runner root-equivalent access to that host's Docker; see [37-runner-docker-sock-security.md](37-runner-docker-sock-security.md) for the trade-offs and hardening options.

### Several orgs on one runner

One runner process can serve several orgs: pass one token per org and it runs an independent poll loop for each, so a busy step in one org doesn't hold up another. A revoked token only stops its own loop.

```sh
docker run -d --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/mergecrew/runner-agent:latest \
    --token mca_acme_<secret> \
    --token mca_beta_<secret> \
    --api-url https://<your-mergecrew-url>
```

Or set `MERGECREW_AGENT_TOKENS=mca_acme_…,mca_beta_…`. Resolution order: repeated `--token`, then `MERGECREW_AGENT_TOKENS`, then `MERGECREW_AGENT_TOKEN`. Logs carry only the `mca_<org>_<6>` token prefix, never the secret, so `docker logs mergecrew-runner | jq -r 'select(.token=="mca_acme_ABC123")'` filters to one org.

## Network posture

- **Outbound HTTPS only.** Allow egress to your Mergecrew URL, plus whatever your builds need (GitHub, package registries). No port forwarding.
- **Long-poll.** Requests stay open for up to 30 seconds while idle. A proxy between the runner and Mergecrew needs an idle timeout of at least 35 seconds.
- **Long-poll limit per org.** Each long-poll (`/poll`, `/sandbox-ops-poll`) holds its own Redis connection on the API, never the shared one. An org can have up to `RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG` (default 16) open at once per API instance; past that the API answers `429` and the agent backs off and retries.
- **Docker.** With the `docker` driver, mount the socket (as above) or point `DOCKER_HOST` at a remote daemon.

## Operations

### Online badge

The settings pages compute the badge from the runner's last check-in: **online** under a minute ago, **idle** under five minutes, **offline** after that. "Never seen" means the token was issued but no runner has used it yet.

### Revoking a token

**Settings → Agent tokens → Revoke**. The runner's next request gets `401` and the container exits with code 4. Issue a new token to reconnect.

### Upgrading

`docker pull ghcr.io/mergecrew/runner-agent:latest` and restart the container (`docker compose up -d` or `systemctl restart mergecrew-runner`). Steps in flight on the old container fail, so upgrade between runs.

### Troubleshooting

- **The wizard's runner step stays pending.** It completes once a runner has checked in with an unrevoked token. Check the container is running (`docker ps`) and its logs for `agent online`.
- **Runner shows offline.** The only dependency is the Mergecrew URL. Look for DNS failures, connection refused or TLS errors in the logs, and check a proxy isn't cutting the 30-second long-poll.
- **`401` in the runner logs.** The token was revoked or mistyped. Issue a new one.
- **`pull access denied` / `unauthorized` when pulling the image.** The image is public; make sure you're pulling `ghcr.io/mergecrew/runner-agent` (not `mergecrew/runner-agent` from Docker Hub) and that the host isn't using stale GHCR credentials (`docker logout ghcr.io`).
- **Online, but runs don't start.** Open the project overview: the Status tile and the "Runs can't start yet" card list what else is missing (an LLM provider, a repo, a dev deploy target).
- **`exec format error`.** The host is 32-bit. Use a 64-bit OS.

## Limits and timeouts

Steps on a bring-your-own runner hold a supervisor slot on the deployment while the agent works, so they are bounded:

| Limit                                                   | Default                                                              | Setting                              |
| ------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------ |
| BYO steps one org may run at once, per supervisor       | half of `RUNNER_CONCURRENCY` (at least 1)                            | `RUNNER_MAX_SLOTS_PER_ORG`           |
| BYO steps across all orgs, per supervisor               | `RUNNER_CONCURRENCY` - 1 (at least 1), so built-in steps keep a slot | `RUNNER_MAX_BYO_SLOTS`               |
| Wall-clock budget for one BYO step                      | 60 minutes                                                           | `RUNNER_REMOTE_STEP_MAX_MS`          |
| Time for the agent to take an op                        | 60 s                                                                 | `RUNNER_AGENT_OP_PICKUP_TIMEOUT_SEC` |
| Time to answer an `exec`                                | its own timeout + 60 s (10 min when unset, 15 min max)               |                                      |
| Time to answer `start` / other ops                      | 5 min / 2 min                                                        |                                      |
| Concurrency cap for an untrusted org (`0` = this value) | 4                                                                    | `ORG_CONCURRENCY_CAP_MAX`            |

A step over its org's slot limit goes back to the queue for a few seconds and other orgs' steps run meanwhile. A step over its budget is aborted like a cancellation.

## Protocol (for debugging)

### Job endpoints

| Endpoint                         | Auth                   | Purpose                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/runner-agent/hello`    | `Bearer <agent-token>` | Checks the token; returns the agent and org names.                                                                                                                                                                                                                                                                                       |
| `POST /v1/runner-agent/poll`     | `Bearer <agent-token>` | Long-poll the org's job queue (`runner-agent:queue:<orgId>`). Returns `{kind:'idle'}` after `timeout=<sec>` (max 30) or `{kind:'job', ...payload}` on hit. The agent that receives a job is recorded as the step's claimant; only it may then poll or answer that step's sandbox ops. Per-step agents receive only their own step's job. |
| `POST /v1/runner-agent/exchange` | none (the code)        | Body `{code}`. Trades a per-step agent's one-time `mcx_…` code for its `mca_…` token. Works once, and only within 15 minutes of the launch.                                                                                                                                                                                              |

The agent never reports step progress or outcomes: the supervisor runs the step and records its result. The agent only executes sandbox ops.

### Per-step agents (GitHub Actions, Fargate BYO)

For the `github_actions` and `fargate_byo` profiles the supervisor launches an agent for one step. That agent is given a one-time exchange code, not a token; it redeems the code at startup. The resulting token:

- acts only on its step (job poll, sandbox ops);
- expires after the remote step budget (`RUNNER_REMOTE_STEP_MAX_MS`, default 60 minutes) plus 5 minutes;
- stops working as soon as the step ends, and is revoked by the supervisor when it does.

### Sandbox-op mediator (V2.ag / ADR-0009 step 2)

Three endpoints, **two auth modes**: the supervisor authenticates dispatch with the step's [step credential](../02-architecture/11-security.md#step-credentials) plus a per-step dispatch token; the agent uses its bearer token for poll + result. The API still accepts `MERGECREW_INTERNAL_TOKEN` in place of the step credential from older supervisors.

**Signed ops.** When the supervisor starts a step on a bring-your-own runner it stores the sha256 of a random per-step dispatch token on the step row and sends the token (`x-mergecrew-dispatch-token`) with every op; the API refuses dispatch without it, after it expires, or once the step has ended. The API signs every op it dispatches (HMAC-SHA256 with a per-step key derived from `RUNNER_AGENT_OPS_SIGNING_KEY`, or from `JWT_SECRET` when that is unset). The agent receives the step's key with the job on `/poll` and runs only ops whose signature, step id and age check out, each op id once; the only unsigned op it accepts is the `step-done` stop signal. Anything that reaches a step's ops list without going through dispatch is dropped by the API and refused by the agent.

**No host mounts.** On `start` the agent always uses its own per-run directory as the workspace and ignores cache mounts and any other host path in the request.

| Endpoint                                                 | Auth                                      | Purpose                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/runner-agent/sandbox-ops/:stepId/:op`          | `Bearer <step credential>` + dispatch token | Supervisor's `HttpSandboxDriver` calls this per op. Server generates `opId`, signs and LPUSHes `{opId, op, args, signed, sig}` to `runner-agent:sandbox-ops:<stepId>`, BRPOPs `runner-agent:sandbox-results:<stepId>:<opId>` (max 15min), returns the agent's result envelope verbatim. |
| `POST /v1/runner-agent/sandbox-ops-poll`                 | `Bearer <agent-token>`                    | Body `{stepId, timeoutSec?}` (default 30s, capped at 30s). BRPOPs the per-step ops list. Returns `{kind:'idle'}` or `{kind:'op', opId, op, args}`. Only the agent that claimed the step (or the per-step agent bound to it) may call it.                                                |
| `POST /v1/runner-agent/sandbox-ops/:stepId/:opId/result` | `Bearer <agent-token>`                    | Body `{ok: bool, result?, error?}`. LPUSHes the envelope onto the result list, unblocking the supervisor's BRPOP. Sets a 1h TTL on the key. Same claimant rule as the poll.                                                                                                             |

Why two queues per step (ops + per-op result) instead of one shared channel: results are correlated by `opId`, and the supervisor needs to wait on **its specific** dispatch, not whichever ops finish first. A per-`opId` result list gives BRPOP exactly one thing to wake on.

Why the supervisor calls the API at all (rather than going directly to Redis): keeps a single auth + audit surface for everything that crosses the boundary, lets the same code path serve self-host deployments where the supervisor and API are on different hosts.

The supervisor routes `agent`-profile steps through `HttpSandboxDriver` (`apps/runner/src/main.ts`): the agent loop runs deployment-side and each shell command or file operation runs on the runner.

