# `@mergecrew/runner-agent`

Bring-your-own runner agent for [Mergecrew](https://github.com/mergecrew/mergecrew). One process runs on **your** machine (laptop, EC2 box, k8s pod, anywhere with outbound HTTPS) and executes your org's steps locally, so a hosted Mergecrew deployment never has to run your containers on its own VM.

See [ADR-0002](../../docs/adrs/0002-per-org-runner-profile.md) and [ADR-0003](../../docs/adrs/0003-runner-agent-long-poll.md) for the model and transport choice.

## Status

Per [ADR-0009](../../docs/adrs/0009-byo-agent-as-remote-sandbox-driver.md), the agent is the **remote `SandboxDriver`** for steps owned by orgs whose `runner_profile.kind` is `agent` (and, launched per step, `github_actions` and `fargate_byo`). The deployment-side supervisor (`apps/runner`) runs the agent loop (`runStep`) and marshals each shell command / file op into a POST that the agent picks up via long-poll, executes locally (using a process or docker driver), and replies to.

What the agent holds and checks:

- **Its token.** An `mca_…` agent token from the org settings, or, for a per-step agent, a one-time `mcx_…` launch code that it trades at startup for a token bound to that step. A step-bound token expires with the step.
- **Claims.** The agent that takes a step's job is the only one that may poll or answer that step's operations.
- **Signed operations.** With each job the agent receives a per-step key. It runs only operations whose HMAC signature, step id and age check out, and each operation id once (`src/op-verifier.ts`). On `start` it always uses its own per-run directory and ignores host paths in the request.
- **Nothing else.** No database access, no deployment encryption key, no LLM keys and no GitHub App private key. Model calls stay on the deployment.

Protocol details: [Runners § Protocol](../../docs/runners.md#protocol-for-debugging). Where it fits: [runner isolation](../../docs/internals/security.md#runner-isolation).

Setup, Docker Compose and systemd examples, and troubleshooting: [docs/runners.md#bring-your-own-runner](../../docs/runners.md#bring-your-own-runner).

## Quickstart

Pick **Your own runner (self-hosted)** on the org's **Settings → Runner profile**, then issue a token on **Settings → Agent tokens**. That page shows the full command with the token filled in; this one ends with `--dry-run`, which prints the resolved config and exits:

```sh
docker run --rm \
  --name mergecrew-runner-agent \
  -v /var/run/docker.sock:/var/run/docker.sock \
  ghcr.io/mergecrew/runner-agent:latest \
    --token mca_acme_XXXXXXXXXXXXXXXXXXXXXXXXXX \
    --api-url https://<your-mergecrew-url> \
    --name homelab-1 \
    --driver docker \
    --dry-run
```

### Flags

| Flag               | Env                                                | Default    | Notes                                                                                                                            |
| ------------------ | -------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `--token`          | `MERGECREW_AGENT_TOKEN` / `MERGECREW_AGENT_TOKENS` | _required_ | Bearer issued from the org settings UI. Repeat `--token` for multi-org.                                                          |
| `--api-url`        | `MERGECREW_API_URL`                                | _required_ | Mergecrew API base URL.                                                                                                          |
| `--name`           | `MERGECREW_AGENT_NAME`                             | `hostname` | Display name in the org settings.                                                                                                |
| `--driver`         | `MERGECREW_AGENT_DRIVER`                           | `docker`   | `process` (no isolation) or `docker`.                                                                                            |
| `--concurrency`    | `MERGECREW_AGENT_CONCURRENCY`                      | `1`        | Parallel jobs per token; total in-flight = `concurrency × tokens.length`.                                                        |
| `--workspace-root` | `MERGECREW_AGENT_WORKSPACE_ROOT`                   | see below  | Per-run checkouts. `docker`: `/var/lib/mergecrew-runner`, mounted from the host at the same path. `process`: under the temp dir. |
| `--dry-run`        | `MERGECREW_AGENT_DRY_RUN`                          | `0`        | Print config and exit.                                                                                                           |
| `--help`           | —                                                  |            | Show usage.                                                                                                                      |

### Multi-org mode (#774)

One agent process can host pollers for **N orgs at once** — handy for a homelab box that serves both your personal and work tenants, or a contractor who runs a single VM for several clients. Each token still belongs to exactly one org; the agent spawns one independent poller per token, so a busy step for org A doesn't stall org B.

Specify tokens in either of these forms:

```sh
# Repeated CLI flag — wins over any env var
docker run --rm ghcr.io/mergecrew/runner-agent:latest \
  --token mca_acme_AAA... \
  --token mca_beta_BBB... \
  --api-url https://<your-mergecrew-url>

# Comma-separated env (single value also accepted via legacy MERGECREW_AGENT_TOKEN)
docker run --rm \
  -e MERGECREW_AGENT_TOKENS=mca_acme_AAA...,mca_beta_BBB... \
  -e MERGECREW_API_URL=https://<your-mergecrew-url> \
  ghcr.io/mergecrew/runner-agent:latest
```

Resolution order is **repeated `--token`** > `MERGECREW_AGENT_TOKENS` (csv) > legacy `MERGECREW_AGENT_TOKEN` (single). Each poller logs with a `token` field carrying the `mca_<org>_<6>` prefix so `jq -r 'select(.token=="mca_acme_ABC123")'` filters per-org. A revoked token (`401`) only tears down its own poller — the rest keep running.

### Recommended setup

- **Outbound HTTPS only.** The agent makes no inbound connections; no port exposure needed.
- **Same-path workspace mount** for the `docker` driver: `-v /var/lib/mergecrew-runner:/var/lib/mergecrew-runner`, owned by uid 1000 on the host. The host's Docker daemon mounts each run's checkout into its sandbox from the host, so the path has to match.
- **`--group-add "$(stat -c %g /var/run/docker.sock)"`** so the image's non-root user can open the socket.
- **Exit codes:** `0` stopped, `1` unexpected error, `2` bad config or setup (logged as `setup error:` with the fix), `4` every token rejected (after an hour's wait, so a restart policy doesn't loop).
- **`/var/run/docker.sock` mount** for the `docker` driver. Without it the agent can't launch sandboxes for jobs. Socket access is root-equivalent on that host, so run the agent on a machine dedicated to builds; [Docker socket security](../../docs/runners.md#docker-api-proxy) lists hardening options.

### Self-host: skip the agent

If you're running Mergecrew locally (`docker compose -f docker-compose.full.yml up`), you don't need this image — your org is the deployment owner, the trusted-org gate places you in the `instance_builtin` profile, and the bundled supervisor runs work for you. See [`docs/self-hosting.md`](../../docs/self-hosting.md).

## Development

```sh
pnpm --filter @mergecrew/runner-agent build
pnpm --filter @mergecrew/runner-agent test
node apps/runner-agent/dist/main.js --token x --api-url http://localhost:4000 --dry-run
```
