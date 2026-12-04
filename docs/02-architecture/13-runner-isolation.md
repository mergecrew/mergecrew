# Runner isolation

How Mergecrew runs an agent step so that the code the agent writes and runs is kept away from the platform and from other tenants. The first part describes the system as it is. [Design background](#design-background) at the end records the options we weighed.

Decisions behind this page: [ADR-0002](../adrs/0002-per-org-runner-profile.md) (per-org runner profile), [ADR-0006](../adrs/0006-trusted-org-gating.md) (trusted orgs), [ADR-0009](../adrs/0009-byo-agent-as-remote-sandbox-driver.md) (runner agent as a remote sandbox), [ADR-0010](../adrs/0010-step-scoped-credentials.md) (step-scoped credentials) [ADR-0011](../adrs/0011-docker-api-proxy.md) (Docker API proxy) and [ADR-0012](../adrs/0012-docker-policy-proxy.md) (sandbox policy proxy).

## Where a step runs

Each org picks a **runner profile** on **Settings → Runner profile**. The orchestrator routes every step by that profile.

| Profile            | Where build commands run                                                                          | Who can use it                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `instance_builtin` | Sandbox containers on the deployment's own Docker host                                            | Only orgs the deployment trusts (`MERGECREW_TRUSTED_ORG_IDS`, `MERGECREW_OWNER_ORG_ID`) |
| `agent`            | The org's own machine, through [`runner-agent`](../03-infrastructure/34-runner-agent.md)          | Any org                                                                                 |
| `fargate_byo`      | An ECS task in the org's AWS account ([guide](../03-infrastructure/35-runner-fargate-byo.md))     | Any org                                                                                 |
| `github_actions`   | A workflow run in a repo the org owns ([guide](../03-infrastructure/36-runner-github-actions.md)) | Any org                                                                                 |
| `none` (default)   | Nowhere. Runs can't start until the org picks a profile.                                          | n/a                                                                                     |

In every profile the **agent loop stays on the deployment**. The runner service (`apps/runner`, also called the supervisor) calls the model, decides which tools to run, and records the result. Only build and shell work goes to the sandbox. For bring-your-own profiles the supervisor sends each sandbox operation over HTTPS to a runner agent ([ADR-0009](../adrs/0009-byo-agent-as-remote-sandbox-driver.md)).

## The supervisor and the sandbox

The runner consumes `runner.step.instance` jobs. For each step it:

1. trades the step's signed credential with the API for that step's secrets ([Credentials](#credentials));
2. clones or updates the run's workspace under `/var/mergecrew/work/<run id>/`;
3. starts a sandbox through its `SandboxDriver` and runs the agent loop;
4. stops the sandbox when the step ends, and replies to the orchestrator on `orchestrator.step-reply`.

The driver is chosen by `RUNNER_SANDBOX` (`packages/sandbox-driver/src/factory.ts`):

| Value                | Driver                                | Use                                                                                                              |
| -------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| unset or `docker`    | One container per step                | The default.                                                                                                     |
| `kubernetes` / `k8s` | One Pod per step                      | Operators on Kubernetes ([guide](../03-infrastructure/30-runner-kubernetes.md)).                                 |
| `fargate`            | One ECS task per step                 | Operators on AWS ([guide](../03-infrastructure/31-runner-fargate.md)).                                           |
| `process`            | Commands run inside the runner itself | Local development only. Refused with `NODE_ENV=production` unless `MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1`. |

The trial stack (`docker-compose.full.yml`) uses `process` with `NODE_ENV=development`. `docker-compose.prod.yml` uses `docker`.

**Minimal environment.** The runner image's entrypoint (`infra/docker/runner-entrypoint.sh`) starts the runner with a short list of variables (`PATH`, `HOME`, locale, `NODE_*` and TLS settings). Everything else is handed over in a `0600` file that the runner reads and deletes at boot (`apps/runner/src/boot-env.ts`). A sandbox starts from its own allowlist (`PATH`, `HOME`, locale, `TZ`, `CI`, terminal settings; `packages/sandbox-driver/src/env.ts`), and the `docker` CLI gets only the Docker connection variables. Nothing from the runner's environment reaches a build by default.

## One step, end to end

```mermaid
sequenceDiagram
    autonumber
    participant O as orchestrator
    participant Q as Redis (BullMQ)
    participant R as runner
    participant A as api
    participant P as docker-policy + docker-proxy
    participant S as sandbox container

    O->>O: bump the step's credential generation, sign step credential (step, org, project, generation, expiry)
    O->>Q: runner.step.instance job + credential
    Q->>R: deliver job
    R->>A: POST /v1/runner/steps/:id/credentials
    A->>A: check signature, expiry, current generation, step and run still active
    A-->>R: LLM keys, tracker tokens
    R->>A: POST /v1/runner/steps/:id/installation-token
    A-->>R: token for the connected repo only, no actions or workflows
    R->>R: clone or update the workspace
    R->>P: create + start sandbox (flags checked by the driver, then the body by docker-policy)
    P->>S: start: non-root, read-only, no capabilities, no network
    loop agent loop
        R->>R: model call
        R->>P: exec build or test command
        P->>S: exec
        S-->>R: output
    end
    R->>P: remove sandbox (always, also on error)
    R->>Q: orchestrator.step-reply
    Note over A,R: the credential stops working once the step or run ends, or the step is re-dispatched
```

## The docker driver

`DockerDriver` (`packages/sandbox-driver/src/docker-driver.ts`) starts one container per step, named `mergecrew-<run uuid>-<8 hex>` and labelled with the run, project and org ids. It creates the container (`docker create --name`) and then starts it by that name; every later call (exec, inspect, kill, remove) uses the name too, never a container id. Every container gets:

- `--user` set to the runner's own uid and gid (10003 in `docker-compose.prod.yml`), which owns the workspace; a runner running as root uses 1001:1001 and chowns the workspace first. There is no setting for it.
- `--rm`, so a container whose keep-alive ran out removes itself.
- `--read-only`, with tmpfs at `/tmp` and `/home/mergecrew`.
- the step's workspace mounted read-write at `/workspace`, its `.git` directory mounted read-only on top, and the project's cache directories ([cache paths](../03-infrastructure/22-runner-images.md#setup-script--cache-paths-572));
- `--cap-drop ALL` and `--security-opt no-new-privileges`;
- CPU, memory, pids and open-file limits;
- `--network none`, unless the project declares `runner.egress.allow` and the operator has set up an egress network ([runner network policy](../03-infrastructure/23-runner-network-policy.md));
- an optional OCI runtime such as gVisor (`RUNNER_OCI_RUNTIME`).

Before any Docker API call, `run-args-policy.ts` checks the full argument list against an allowlist of flags. It refuses privileged mode, added capabilities, devices, host namespaces, host or container networks and bind mounts outside the workspace and cache roots.

**Docker API access.** In `docker-compose.prod.yml` the runner never mounts the Docker socket. It sets `DOCKER_HOST=tcp://docker-policy:2375`. `docker-policy` checks every container create body and image pull against the sandbox policy (user, read-only root, capabilities, namespaces, mounts, network, runtime, resource ceilings, image registry), then forwards the request to `docker-proxy`, the only holder of the socket, which allows only the calls the driver needs. Every per-container call must name a sandbox container, and the runner can't list containers. See [Docker socket security](../03-infrastructure/37-runner-docker-sock-security.md), [ADR-0011](../adrs/0011-docker-api-proxy.md) and [ADR-0012](../adrs/0012-docker-policy-proxy.md).

**Images.** The image comes from the project's `runner.image`, else `RUNNER_DEFAULT_IMAGE` (unset: `node:20-bookworm-slim`). Only images from `RUNNER_SANDBOX_IMAGE_REGISTRIES` start (default: official Docker Hub images and `ghcr.io/mergecrew/`). The driver checks the image's repository, whatever its tag or digest, before any Docker call, so a refused image is never pulled. Stock images, the image contract and the allowlist are in [runner images](../03-infrastructure/22-runner-images.md).

### Lifecycle and ceilings

- A sandbox's keep-alive process exits after `RUNNER_SANDBOX_MAX_LIFETIME` (default 6 h).
- The runner removes every sandbox it started when the step ends, whether the step succeeded, failed or was cancelled (`apps/runner/src/sandbox-guard.ts`).
- An orphan sweep runs at startup and every 15 minutes. It goes through the sandbox names the driver recorded when it created them (`<RUNNER_WORKSPACE_ROOT>/.sandboxes/`), and removes stopped sandboxes older than an hour and sandboxes still running 15 minutes past their lifetime.
- A project's `runner.resources` can ask for less than the operator ceilings, never more: `RUNNER_SANDBOX_MAX_CPU`, `RUNNER_SANDBOX_MAX_MEMORY`, `RUNNER_SANDBOX_MAX_PIDS`, `RUNNER_SANDBOX_MAX_TIMEOUT` (per command), `RUNNER_SANDBOX_MAX_DISK` (workspace size) and `RUNNER_WORK_MIN_FREE_DISK` (free space on the host). Defaults are in [runner images § Sandbox ceilings](../03-infrastructure/22-runner-images.md#sandbox-ceilings).
- The workspace itself lives for the whole run, so later steps see earlier steps' work. It is deleted when the run ends, through the `runner.workspace-cleanup` queue.

## Credentials

The production runner holds no key that unlocks other tenants' data: no `KMS_MASTER_KEY`, no GitHub App private key and no internal API token. For each step it gets:

- the org's LLM provider keys and the project's tracker tokens, from `POST /v1/runner/steps/:stepId/credentials`;
- a GitHub installation token for the project's connected repository only, with no `actions`, `workflows` or administration permission, from `POST /v1/runner/steps/:stepId/installation-token`.

Both routes need the step credential the orchestrator signed for this dispatch of the step. It expires after the step's own max lifetime plus 30 minutes: `RUNNER_SANDBOX_MAX_LIFETIME` (default 6 h) on the built-in runner, `RUNNER_REMOTE_STEP_MAX_MS` (default 1 h) on a bring-your-own runner, and never more than 12 hours. Both routes refuse it once the step is no longer pending or running, once its run has finished, and once the step has been dispatched again (a heartbeat re-dispatch issues a new credential and revokes the old one). The runner fetches the step's secrets once per step, including for steps on the GitHub Actions runner profile. Secrets stay in the runner's memory. The clone token reaches `git` as a per-call header, never in `.git/config` or on the command line. Known secret values are blocked from outbound tool calls (`packages/skills/src/secret-scanner.ts`).

[Security § Credential map](11-security.md#credential-map) shows which service holds which secret.

## Workspace writes and path rules

Every file write the agent asks for goes through the policy engine (`packages/agent-runtime/src/policy.ts`) before it reaches the workspace:

- The path is normalised first, so `docs/../src/x.ts` is checked as `src/x.ts`. A path that resolves outside the workspace is refused.
- The normalised path is matched against one table of built-in rules, `PATH_RULES` in `packages/domain/src/path-rules.ts`. `secret` paths (env files, keys, credentials, infrastructure state) are never writable. `review` paths (CI, containers, infrastructure, `mergecrew.yaml`, migrations, auth, billing) need a human approval. `risk` paths raise the risk score. See [blast radius § Built-in path rules](../03-infrastructure/10-blast-radius.md#built-in-path-rules).
- The agent's own `do_not_touch` globs and the project's sensitive-path patterns apply on top.

Which tools each agent kind may call is set in one place too: `packages/domain/src/agent-tool-policy.ts`. See [agentic runtime](04-agentic-runtime.md).

## Bring-your-own runners

For the `agent`, `fargate_byo` and `github_actions` profiles the supervisor uses `HttpSandboxDriver`. Each sandbox operation goes to the API, which queues it for the runner agent that claimed the step. The agent runs it with its own local driver and posts the result back. The agent never receives database access, the KMS key, LLM keys or the step credential.

- **Claims.** The first agent to take a step's job becomes its claimant. Only that agent can poll or answer the step's operations.
- **Signed operations.** The API signs every operation with a per-step key. The agent runs only operations whose signature, step and age check out, and each one once.
- **Per-step agents.** GitHub Actions and Fargate BYO runs start an agent with a one-time launch code. It trades the code for a token that works only for that step and expires with it.
- **Fairness.** Each supervisor limits how many BYO steps one org can hold (`RUNNER_MAX_SLOTS_PER_ORG`) and keeps at least one slot for built-in steps (`RUNNER_MAX_BYO_SLOTS`). A step over the limit goes back to the queue for a few seconds.

Details: [runner agent](../03-infrastructure/34-runner-agent.md).

## Future work

- Daemon-level enforcement of container-create rules: an authorization plugin, rootless Docker or gVisor as the default. Operators can add each today ([Docker socket security](../03-infrastructure/37-runner-docker-sock-security.md)).
- A per-run DNS resolver with the project's own allowlist, and an egress proxy that reports blocked hosts per run ([runner network policy](../03-infrastructure/23-runner-network-policy.md)).
- Moving the runner's remaining deployment-wide settings (deploy-provider tokens, AWS variables, the system database URL) behind the API, like the step secrets.

## Design background

The unit of execution is a **per-step OCI container with a per-project image**, driven by the supervisor through a small `SandboxDriver` interface (`start`, `exec`, `readFile`, `writeFile`, `kill`, `stop`; `packages/sandbox-driver/src/types.ts`). The agent loop and the skills don't know which driver is behind it.

### Isolation primitive

| Option                       | Strength                                  | Cost                        | Where it fits                                                             |
| ---------------------------- | ----------------------------------------- | --------------------------- | ------------------------------------------------------------------------- |
| OCI container (`runc`)       | Namespaces, cgroups, seccomp              | ~100 ms start               | The default. Works on any Linux host with Docker.                         |
| gVisor (`runsc`)             | Userspace kernel                          | 5–30% on syscall-heavy work | `RUNNER_OCI_RUNTIME=runsc`, no code change.                               |
| Sysbox, Kata                 | Stronger uid mapping / a VM per container | Heavier                     | Same switch.                                                              |
| Firecracker microVM (E2B)    | Hardware virtualisation                   | Significant ops surface     | Run `runner-agent` inside it ([decision](14-runner-microvm-decision.md)). |
| Kubernetes Pod, Fargate task | Strong with cluster policy                | Cluster or per-task cost    | The `kubernetes` and `fargate` drivers.                                   |

We chose a container per step with a pluggable OCI runtime: the simplest credible default for self-hosters, with stronger runtimes one setting away.

### Image strategy

A project picks its image with `runner.image`. The stock images (`ghcr.io/mergecrew/runner-node`, `-python`, `-go`, `-java`, `-polyglot`) pin every tool and ship `mise`, so `.tool-versions` works without a custom image. Devcontainer builds exist behind `MERGECREW_ENABLE_DEVCONTAINER_BUILD=1` for dedicated single-tenant hosts only. See [runner images](../03-infrastructure/22-runner-images.md).

### Tooling install

`runner.setup` runs once per workspace, before the first agent step, and is skipped when unchanged. `mise install` runs when the repo has `.tool-versions` or `.mise.toml`.

### Networking

The default is no network at all. Projects that need outbound access declare `runner.egress.allow`; the operator provides a Docker network with a default-drop nftables ruleset and an optional DNS allowlist resolver. The driver only chooses the network; it needs no `CAP_NET_ADMIN`.

### Caching and cold start

Per-project cache directories (`runner.cache.paths`) live under `/var/mergecrew/cache/<org id>/<project id>/`, so caches never cross orgs. Images are pulled once per host and reused.

### Comparable systems

GitHub Actions hosted runners use a VM per job; Codespaces and Daytona use a container per workspace with `devcontainer.json`; Fly Machines and E2B use Firecracker microVMs. Mergecrew follows the common pattern: an OCI image as the artifact, a container per unit of work, and a microVM path for operators who want it.
