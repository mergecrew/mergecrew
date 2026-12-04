# BYO runner agent

The `mergecrew/runner-agent` container is the **bring-your-own** execution layer for orgs whose `runner_profile.kind = 'agent'`. The deployment never runs that org's containers on its own VM; the agent runs on the org's machine (laptop, EC2 box, EKS pod, anywhere with outbound HTTPS) and pulls jobs over a long-poll protocol.

Architectural rationale lives in [ADR-0002](../adrs/0002-per-org-runner-profile.md) (per-org runner profile), [ADR-0003](../adrs/0003-runner-agent-long-poll.md) (transport), [ADR-0004](../adrs/0004-runner-agent-token-storage.md) (token storage), and [ADR-0005](../adrs/0005-per-profile-queues.md) (queue topology).

## Status (V2.af)

The **protocol scaffolding** ships in #766 — long-poll, heartbeat, events, outcome — end-to-end and visible in the run timeline.

**Agent-side executor (V2.ag step 3, ADR-0009 Architecture A):** the agent is now the remote `SandboxDriver` for the step. When `/poll` returns a job, the agent switches to long-polling `/sandbox-ops-poll`, executes each op (`start`, `exec`, `readFile`, `writeFile`, `kill`, `stop`) against a local `ProcessDriver` or `DockerDriver`, and POSTs results back. The supervisor runs `runStep` deployment-side; the agent's job is to be its sandbox.

**Supervisor wiring (V2.ag step 4):** when `runner_profile.kind = 'agent'`, the orchestrator dispatches to BOTH the supervisor's `runner.step.instance` queue (with `executor: 'agent'` payload marker) AND the agent's per-org claim list. The supervisor reads the marker, constructs `HttpSandboxDriver(baseUrl=API, authToken=MERGECREW_INTERNAL_TOKEN, stepId)`, and threads it through `runStep`. Workspace bootstrap branches on the marker too: agent-profile uses `bootstrapWorkspaceViaDriver` which runs `git clone` inside the agent's sandbox via `driver.exec` (using a 1-hour installation token minted by the supervisor's GitHub App credentials). The supervisor's host workspace is never populated for agent-profile steps. After `runStep` returns, the supervisor pushes a `step-done` sentinel to the per-step ops list so the agent exits its loop without burning the idle heuristic.

**E2E (V2.ag step 5):** the loop above hasn't been exercised against a real agent + supervisor + Docker pair end-to-end yet — that's the next slice.

What this means for now:

- Operators can enrol, run, and observe an agent end-to-end (online badge, heartbeat, audit log).
- A step that lands on the agent fails closed with a clear reason in the timeline.
- The orchestrator's `onStepReply` consumes the agent's outcome the same way it consumes the supervisor's, so workflows advance / pause cleanly.

When #782 ships, no protocol changes are required — only the executor body changes.

## Quickstart

After your org admin issues an enrolment token at **Settings → Runner agents → Enrol agent**:

```sh
docker run --rm \
  --name mergecrew-runner-agent \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/mergecrew/runner-agent:latest \
    --token mca_<orgSlug>_XXXXXXXXXXXXXXXXXXXXXXXXXX \
    --api-url https://mergecrew.dev \
    --name homelab-1 \
    --driver docker
```

The agent will log `agent online` on first contact, then settle into the poll loop. The org settings page shows the agent's `lastSeenAt` updating.

## Configuration

| Flag                  | Env                                                | Default    | Notes                                                                       |
| --------------------- | -------------------------------------------------- | ---------- | --------------------------------------------------------------------------- |
| `--token`             | `MERGECREW_AGENT_TOKEN` / `MERGECREW_AGENT_TOKENS` | _required_ | Bearer issued from the org settings UI. Repeat `--token` for multi-org.     |
| `--api-url`           | `MERGECREW_API_URL`                                | _required_ | Mergecrew API base URL.                                                     |
| `--name`              | `MERGECREW_AGENT_NAME`                             | `hostname` | Display name in the org settings.                                           |
| `--driver`            | `MERGECREW_AGENT_DRIVER`                           | `docker`   | `process` (no isolation) or `docker`.                                       |
| `--concurrency`       | `MERGECREW_AGENT_CONCURRENCY`                      | `1`        | Parallel jobs per token; total in-flight = `concurrency × tokens.length`.   |
| `--dry-run`           | `MERGECREW_AGENT_DRY_RUN`                          | `0`        | Print config and exit.                                                      |

### Multi-org mode (#774)

A single agent process can host pollers for **multiple orgs** at the same time — pass one bearer per org and the agent runs an independent poll loop for each. Each poller authenticates against its own org's API surface, so a stalled or busy step for org A doesn't slow down org B; a revoked token (`401`) only tears down its own poller.

```sh
# Repeated CLI flag (wins over env vars)
docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/mergecrew/runner-agent:latest \
    --token mca_acme_AAA...  \
    --token mca_beta_BBB...  \
    --api-url https://mergecrew.dev

# Or via comma-separated env (legacy MERGECREW_AGENT_TOKEN still works for a single org)
docker run --rm \
  -e MERGECREW_AGENT_TOKENS=mca_acme_AAA...,mca_beta_BBB... \
  -e MERGECREW_API_URL=https://mergecrew.dev \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/mergecrew/runner-agent:latest
```

Resolution order is **repeated `--token`** > `MERGECREW_AGENT_TOKENS` (csv) > legacy `MERGECREW_AGENT_TOKEN` (single value).

Each poller logs with a `token` field carrying the `mca_<org>_<6>` prefix (never the full secret), so:

```sh
docker logs mergecrew-runner-agent | jq -r 'select(.token=="mca_acme_ABC123")'
```

filters to one org's lines without exposing the bearer.

Sizing: `--concurrency` is **per token**, so total in-flight = `concurrency × tokens.length`. A box with `--concurrency 2 --token A --token B` will run up to 4 sandboxes at once.

## Network posture

- **Outbound HTTPS only.** The agent makes no inbound connections. Allow `${MERGECREW_API_URL}` egress; no port forwarding needed.
- **Idle long-poll budget: 30 s.** Set the load balancer / proxy `idle_timeout` to ≥ 35 s on the API side.
- **Long-poll limit per org.** Each long-poll (`/poll`, `/sandbox-ops-poll`) holds its own Redis connection on the API, never the shared one. An org can have up to `RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG` (default 16) open at once per API instance; past that the API answers `429` and the agent backs off and retries.
- **Docker socket bind** is recommended for the `docker` driver. Otherwise set `DOCKER_HOST` to a remote daemon.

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

## Protocol (for #782 implementors + debugging)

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

Three endpoints, **two auth modes**: the supervisor uses the shared `MERGECREW_INTERNAL_TOKEN` plus a per-step dispatch token for dispatch; the agent uses its bearer token for poll + result.

**Signed ops.** When the supervisor starts a step on a bring-your-own runner it stores the sha256 of a random per-step dispatch token on the step row and sends the token (`x-mergecrew-dispatch-token`) with every op; the API refuses dispatch without it, after it expires, or once the step has ended. The API signs every op it dispatches (HMAC-SHA256 with a per-step key derived from `RUNNER_AGENT_OPS_SIGNING_KEY`, or from `JWT_SECRET` when that is unset). The agent receives the step's key with the job on `/poll` and runs only ops whose signature, step id and age check out, each op id once; the only unsigned op it accepts is the `step-done` stop signal. Anything that reaches a step's ops list without going through dispatch is dropped by the API and refused by the agent.

**No host mounts.** On `start` the agent always uses its own per-run directory as the workspace and ignores cache mounts and any other host path in the request.

| Endpoint                                                 | Auth                                      | Purpose                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/runner-agent/sandbox-ops/:stepId/:op`          | `Bearer $INTERNAL_TOKEN` + dispatch token | Supervisor's `HttpSandboxDriver` calls this per op. Server generates `opId`, signs and LPUSHes `{opId, op, args, signed, sig}` to `runner-agent:sandbox-ops:<stepId>`, BRPOPs `runner-agent:sandbox-results:<stepId>:<opId>` (max 15min), returns the agent's result envelope verbatim. |
| `POST /v1/runner-agent/sandbox-ops-poll`                 | `Bearer <agent-token>`                    | Body `{stepId, timeoutSec?}` (default 30s, capped at 30s). BRPOPs the per-step ops list. Returns `{kind:'idle'}` or `{kind:'op', opId, op, args}`. Only the agent that claimed the step (or the per-step agent bound to it) may call it.                                                |
| `POST /v1/runner-agent/sandbox-ops/:stepId/:opId/result` | `Bearer <agent-token>`                    | Body `{ok: bool, result?, error?}`. LPUSHes the envelope onto the result list, unblocking the supervisor's BRPOP. Sets a 1h TTL on the key. Same claimant rule as the poll.                                                                                                             |

Why two queues per step (ops + per-op result) instead of one shared channel: results are correlated by `opId`, and the supervisor needs to wait on **its specific** dispatch, not whichever ops finish first. A per-`opId` result list gives BRPOP exactly one thing to wake on.

Why the supervisor calls the API at all (rather than going directly to Redis): keeps a single auth + audit surface for everything that crosses the boundary, lets the same code path serve self-host deployments where the supervisor and API are on different hosts.

The supervisor-side wiring (replacing the in-process `SandboxDriver` with `HttpSandboxDriver` for `kind=agent` steps) lands in a subsequent PR (V2.ag step 4).

## Operations

### Online/offline badge

The org settings UI computes the badge from `last_seen_at`:

- **Green** when `now - last_seen_at < 60s`.
- **Amber** when `< 5 min`.
- **Grey** when older or unset.

The dedicated profile-editor + badge UI ships in [#767](https://github.com/mergecrew/mergecrew/issues/767).

### Revoking

**Settings → Runner agents → Revoke** sets `revoked_at`. The next agent call (any of `/poll`, `/hello`, `/heartbeat`, etc.) returns 401 and the container exits 4. Issue a new token to re-enrol.

### Switching the org to the agent profile

**Settings → Runner → Change profile → BYO agent → Save**. Server validates the trusted-org gate on every PATCH; non-trusted orgs only see the BYO options.

### Troubleshooting

- **Agent shows offline in UI.** Check the container logs — the only outbound dependency is the API URL. Look for connection refused / DNS failure.
- **Agent shows online but jobs don't reach it.** Verify the org's `runner_profiles.kind` is `agent` and that the orchestrator logged `runner.profile_dispatch` with `kind=agent` for the run.
- **`401 from /poll`.** Token revoked or unknown. Re-enrol.
- **`runner_not_configured` in the timeline.** Org has `kind=none` (or a kind without a working dispatcher). Configure the profile from the UI or via the SQL above.

### Long-running deployments

#### `docker-compose` (example)

```yaml
services:
  mergecrew-runner-agent:
    image: ghcr.io/mergecrew/runner-agent:latest
    restart: unless-stopped
    environment:
      MERGECREW_AGENT_TOKEN: ${MERGECREW_AGENT_TOKEN}
      MERGECREW_API_URL: https://mergecrew.dev
      MERGECREW_AGENT_NAME: ${HOSTNAME}
      MERGECREW_AGENT_DRIVER: docker
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
```

#### `systemd` unit (example)

```ini
[Unit]
Description=Mergecrew runner-agent
After=docker.service
Requires=docker.service

[Service]
ExecStart=/usr/bin/docker run --rm \
  --name mergecrew-runner-agent \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e MERGECREW_AGENT_TOKEN=mca_... \
  -e MERGECREW_API_URL=https://mergecrew.dev \
  ghcr.io/mergecrew/runner-agent:latest
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```
