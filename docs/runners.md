# Runners

This page covers where your agents' build and shell work runs: the runner profile each organization picks, the built-in runner and its sandbox, bring-your-own runners, and the operator settings behind them. The agent loop itself (model calls, deciding which tool to run, recording results) always stays on the Mergecrew deployment. Only commands and file operations go to the runner.

## Runner profiles

Each organization picks one **runner profile** on **Settings → Runner profile**. Until it does, no run can start.

| Profile in the UI             | Where commands run                                     | Who can pick it                          |
| ----------------------------- | ------------------------------------------------------ | ---------------------------------------- |
| No runner connected (`none`)  | Nowhere. Runs can't start.                             | The default for every new organization   |
| Your own runner (self-hosted) | A `runner-agent` container on a machine you run        | Any organization                         |
| GitHub Actions in your repo   | A workflow run in a repo you own                       | Any organization                         |
| AWS Fargate in your account   | An ECS task in your AWS account                        | Organizations the deployment has enabled |
| Built-in runner               | Sandbox containers on the deployment's own Docker host | Organizations the deployment has enabled |

To pick one:

1. Open **Settings → Runner profile** (org admins only).
2. Choose a profile, fill in its fields if it has any, and click **Save**.
3. For **Your own runner**, go on to **Settings → Agent tokens** and start a runner ([Bring your own runner](#bring-your-own-runner)).

The setup wizard's runner step sends you to the same page and completes once a profile is saved (for your own runner, once it checks in).

The built-in runner only appears for organizations the operator has enabled by id. Operators: see [Self-hosting § Trust an org for the built-in runner](self-hosting.md#trusted-orgs).

The same page has a **Concurrency cap**: the most agent steps the organization runs at once. `0` means unlimited, or the deployment's ceiling when it sets one.

If runs still can't start, the project overview lists what's missing. See [Troubleshooting § Run now refused](troubleshooting.md#run-not-ready).

## The built-in runner

On the built-in runner, the deployment's runner service starts one **sandbox container** per agent step and runs every build and test command inside it with `docker exec`. When the step ends (passed, failed or cancelled), the sandbox is removed.

Each sandbox:

- runs as a non-root user, with a read-only root filesystem, no Linux capabilities and `no-new-privileges`;
- sees the run's checkout at `/workspace` (its `.git` directory read-only) and the project's cache directories, nothing else from the host;
- gets CPU, memory, process and disk limits;
- has **no network** of its own: with the egress proxy set up, it reaches its stack's package registries and the hosts the project allows, through the proxy only (below);
- starts with a minimal environment. None of the runner's own secrets reach it.

The workspace lives for the whole run, so later steps see earlier steps' work. It is deleted when the run ends.

### Docker API proxy

The runner never touches the host's Docker socket. With `docker-compose.prod.yml` it talks to two proxies:

- **`docker-policy`** checks every container create and image pull against the sandbox policy (user, read-only root, capabilities, mounts, network, resource ceilings, image registry) and refuses anything else.
- **`docker-proxy`** is the only container with the socket. It allows only the Docker API calls the runner needs, only for containers named like a sandbox. The runner can't list, inspect or start any other container.

Both read the same sandbox settings as the runner, so set them once in `.env` and restart. For stronger isolation you can also run rootless Docker on the host, or set `RUNNER_OCI_RUNTIME=runsc` to run sandboxes under gVisor.

### Network egress

Build and test commands often need a package registry (`npm ci`, `pip install`, `go mod download`). Sandboxes never get a direct route out. When the operator runs the **egress proxy**, a sandbox joins an internal Docker network whose only way out is that proxy, and its commands reach just the hosts its project allows. Without the proxy, every sandbox runs with `--network none`.

**What a project may reach.** By default, the package registries for the stack detected in the repository:

| Stack                | Hosts                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Node (npm, pnpm)     | `registry.npmjs.org`                                                                                                          |
| Node (yarn)          | also `registry.yarnpkg.com`, `repo.yarnpkg.com`                                                                               |
| Python               | `pypi.org`, `files.pythonhosted.org`                                                                                          |
| Go                   | `proxy.golang.org`, `sum.golang.org`                                                                                          |
| Rust                 | `index.crates.io`, `static.crates.io`                                                                                         |
| Ruby                 | `rubygems.org`, `index.rubygems.org`                                                                                          |
| Java (Maven, Gradle) | `repo.maven.apache.org`, `repo1.maven.org`, `plugins.gradle.org`, `services.gradle.org` (Gradle: also `downloads.gradle.org`) |
| PHP                  | `repo.packagist.org`                                                                                                          |
| .NET                 | `api.nuget.org`                                                                                                               |

A project adds hosts, or turns the registries off, in `mergecrew.yaml`:

```yaml
runner:
  egress:
    allow: [api.github.com, '*.githubusercontent.com'] # added to the registries
    registries: true # default; false = only the hosts in `allow`
```

`*.example.com` matches subdomains, not `example.com` itself. With `registries: false` and an empty `allow`, the sandbox stays on `--network none`. The agents' own HTTP tools check `allow` on every request too.

**How it is enforced.**

- Sandboxes with egress join `mergecrew-sandbox`, a Docker network created with `internal: true`: no route off the host and no external DNS. Docker manages it; there are no host firewall rules to write. The proxy is the only other container on it.
- Each command in the sandbox gets `HTTPS_PROXY` / `HTTP_PROXY` (and the npm, yarn and Node variants) pointing at the proxy, with a credential that lists the project's hosts, names the run and step, and expires shortly after the command's timeout. The runner signs it with `RUNNER_EGRESS_PROXY_SECRET`; the proxy checks the signature, so it needs no database and keeps no per-project state.
- The proxy allows ports 443 and 80, and only hosts in the credential. It refuses any host that resolves to a private, loopback, link-local, CGNAT, multicast or cloud metadata address (IPv4 and IPv6), and connects to the address it checked.
- HTTPS is tunnelled, not decrypted: the proxy sees the host name, never the traffic.

npm, pnpm, yarn, pip, uv, poetry, git, Go, Cargo, Bundler and Composer pick the proxy up from the environment. Maven and Gradle don't read these variables, and the JDK won't send proxy credentials for HTTPS by default, so Java builds need their own proxy settings or a pre-warmed cache.

**Set it up (docker-compose.prod.yml).** The `runner-egress-proxy` service and the `mergecrew-sandbox` network are already in the file. Add one secret to `.env` and redeploy:

```sh
RUNNER_EGRESS_PROXY_SECRET=<openssl rand -hex 32>
```

The runner logs `sandbox egress: through the egress proxy` at startup. With the secret unset, the proxy refuses every request and the runner keeps sandboxes offline.

| Variable                            | Service      | Default                           | Notes                                                                                                                     |
| ----------------------------------- | ------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `RUNNER_EGRESS_PROXY_SECRET`        | runner proxy | unset (no egress)                 | Same value for both; at least 32 characters.                                                                              |
| `RUNNER_SANDBOX_NETWORK`            | runner       | `mergecrew-sandbox` in compose    | The internal network. Must be created with `internal: true`.                                                              |
| `RUNNER_EGRESS_PROXY_URL`           | runner       | `http://runner-egress-proxy:3128` | The proxy as sandboxes reach it on that network.                                                                          |
| `RUNNER_EGRESS_PROXY_ALLOWED_PORTS` | proxy        | `443,80`                          | Destination ports.                                                                                                        |
| `RUNNER_EGRESS_PROXY_PRIVATE_HOSTS` | proxy        | none                              | Host names that may resolve to private addresses, such as an internal registry mirror. Projects still have to allow them. |

**Check it on the server.**

```sh
docker logs mergecrew-runner 2>&1 | grep 'sandbox egress'
docker network inspect mergecrew-sandbox --format '{{.Internal}}'   # true
docker logs -f mergecrew-runner-egress-proxy                        # one JSON line per decision
```

Run a project's install step (or any run of a Node project) and look for `"event":"egress.allowed"` with its host, run and step. A refused request logs `"event":"egress.denied"` with a `reason`: `host` (not allowed for the project), `port`, a kind of address such as `private` or `metadata`, or a credential problem (`auth_missing`, `bad_signature`, `expired`). The proxy log is the audit trail for sandbox egress; the run page's Network section shows the agents' own HTTP tool requests.

**Limits.**

- Sandboxes on the network can reach each other's open ports. They only listen while a command runs (a test server, for example), but if you host organizations that must not see each other at all, keep in mind that this is one shared network.
- A host you allow can be used to send data out (publishing a package, for example). Allow what builds need, nothing more.
- Without TLS interception the proxy can't stop a client that asks for an allowed name and then talks to another site behind the same CDN.
- Bring-your-own runners don't use the proxy: their sandboxes have no network.

**Upgrading from `RUNNER_EGRESS_NETWORK`.** Earlier releases documented an nftables script for a host-managed egress network. It is gone: its `forward` policy dropped traffic for every container on the host. `RUNNER_EGRESS_NETWORK` (and `RUNNER_DNS_RESOLVER`) still work and log a deprecation warning, and are ignored once the proxy is configured. To move over, set `RUNNER_EGRESS_PROXY_SECRET`, unset `RUNNER_EGRESS_NETWORK`, redeploy, then undo the script: `sudo nft delete table inet mergecrew`, delete `/etc/nftables.d/mergecrew-egress.conf` and its `include` line in `/etc/sysconfig/nftables.conf`, and `docker network rm mergecrew-egress`.

## Bring your own runner

Run the `ghcr.io/mergecrew/runner-agent` container on any machine with Docker and outbound HTTPS: a VM, a home server, a CI box. It pulls work from Mergecrew over HTTPS; nothing connects in to your machine. Your code is checked out and built there.

The runner holds its agent token and, while it runs a step, that step's signing key. It never gets database access, the deployment's encryption key, LLM keys or the GitHub App key.

### Requirements

- Docker on 64-bit Linux (macOS with Docker Desktop works with the changes noted below). The image is published for `linux/amd64` and `linux/arm64`.
- Outbound HTTPS to your Mergecrew URL. No inbound ports.
- CPU, memory and disk like a CI machine for your repo, per concurrent step.

### Connect a runner

1. On **Settings → Runner profile**, choose **Your own runner (self-hosted)** and click **Save**.
2. On **Settings → Agent tokens**, click **Enrol agent**, name the runner (for example `build-box-1`) and click **Issue token**. The page shows the full setup commands with the token filled in, **once**. Copy them now.
3. Run them on your machine. They look like this:

```sh
sudo install -d -o 1000 -g 1000 /var/lib/mergecrew-runner
docker run -d --restart unless-stopped \
  --name mergecrew-runner \
  --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /var/lib/mergecrew-runner:/var/lib/mergecrew-runner \
  ghcr.io/mergecrew/runner-agent:latest \
    --token mca_<org>_<secret> \
    --api-url https://mergecrew.example.com \
    --name build-box-1
```

Within about 30 seconds the runner logs `agent online` and shows an **online** badge on both settings pages. Runs for every project in the organization can now start.

What the extra lines are for:

- **`/var/lib/mergecrew-runner`** holds each run's checkout. The runner asks the host's Docker to start a sandbox container per step with the checkout mounted, and Docker mounts it _from the host_, so the directory must exist on the host at the same path as in the runner container. The runner's user (uid 1000) must own it. Use another directory with `--workspace-root` and the same `-v <dir>:<dir>` mount.
- **`--group-add`** lets the runner's non-root user open the Docker socket by joining the socket's group. The runner doesn't run as root.

If one of these is missing, the runner exits at startup with code 2 and logs `setup error:` with the fix. On Docker Desktop (macOS), `stat -c` doesn't work and `/var/lib` isn't shared with Docker: use `--group-add 0` and a directory under your home folder, mounted at the same path and passed with `--workspace-root`.

`--api-url` must be the address where the deployment's `/v1/` API is reachable from your machine. The setup command shows `MERGECREW_PUBLIC_API_BASE_URL` when the deployment sets it, and otherwise the address you opened Mergecrew at (right when the reverse proxy routes `/v1/` to the API on the same host, as in [self-hosting](self-hosting.md)).

To keep the token out of your shell history, use Docker Compose with an `.env` file:

```yaml
# compose.yaml; .env holds MERGECREW_AGENT_TOKEN=mca_<org>_<secret>
# and DOCKER_GID=<output of: stat -c %g /var/run/docker.sock>
services:
  mergecrew-runner:
    image: ghcr.io/mergecrew/runner-agent:latest
    restart: unless-stopped
    group_add: ['${DOCKER_GID}']
    environment:
      MERGECREW_AGENT_TOKEN: ${MERGECREW_AGENT_TOKEN}
      MERGECREW_API_URL: https://mergecrew.example.com
      MERGECREW_AGENT_NAME: build-box-1
      MERGECREW_AGENT_CONCURRENCY: '2'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /var/lib/mergecrew-runner:/var/lib/mergecrew-runner
```

### Runner options

| Flag               | Environment variable                               | Default        | What it does                                                   |
| ------------------ | -------------------------------------------------- | -------------- | -------------------------------------------------------------- |
| `--token`          | `MERGECREW_AGENT_TOKEN` / `MERGECREW_AGENT_TOKENS` | required       | Token from **Agent tokens**. Repeat for several organizations. |
| `--api-url`        | `MERGECREW_API_URL`                                | required       | The deployment's API URL (where `/v1/` is served).             |
| `--name`           | `MERGECREW_AGENT_NAME`                             | hostname       | Name shown in the settings.                                    |
| `--driver`         | `MERGECREW_AGENT_DRIVER`                           | `docker`       | `docker`: a container per step. `process`: no isolation.       |
| `--concurrency`    | `MERGECREW_AGENT_CONCURRENCY`                      | `1`            | Steps at once, per token.                                      |
| `--workspace-root` | `MERGECREW_AGENT_WORKSPACE_ROOT`                   | see note below | Directory for each run's checkout.                             |
| `--dry-run`        | `MERGECREW_AGENT_DRY_RUN=1`                        | off            | Print the resolved config and exit.                            |

The workspace root defaults to `/var/lib/mergecrew-runner` with the `docker` driver (mount it from the host at the same path) and to a directory under the system temp dir with `process`.

Use the `docker` driver. `process` runs commands directly in the runner container with no isolation; use it only on a disposable machine. Mounting the Docker socket gives the runner root-equivalent access to that host's Docker, so dedicate the machine to it.

**Several organizations on one runner.** Pass one `--token` per organization (or `MERGECREW_AGENT_TOKENS=a,b`). Each token gets its own independent poll loop, so a busy step in one organization doesn't hold up another. Logs show only the `mca_<org>_<6 chars>` prefix of each token.

**Network.** The runner long-polls: idle requests stay open for up to 30 seconds. A proxy between the runner and Mergecrew needs an idle timeout of at least 35 seconds.

**Exit codes.** `0` stopped, `1` unexpected error, `2` bad configuration or setup, `4` every token rejected.

### Day-to-day

- **Status badge.** **online** if the runner checked in less than a minute ago, **idle** under five minutes, **offline** after that. **never seen** means the token was issued but never used.
- **Revoke a token.** **Settings → Agent tokens → Revoke**. The runner gets `401` on its next request and stops polling with that token. Once none of its tokens works, it logs the reason, waits an hour and exits with code `4`, so `--restart unless-stopped` retries the dead token once an hour instead of every minute. Remove the container (`docker rm -f mergecrew-runner`) and start a new one with a new token to reconnect.
- **Upgrade.** `docker pull ghcr.io/mergecrew/runner-agent:latest` and restart the container between runs; steps in flight on the old container fail. `:sha-<7>` tags pin a build.

### Limits (operators)

Steps on bring-your-own runners hold a slot on the deployment's runner service while the agent works, so they are bounded:

| Setting                               | Default                                  | Limits                                       |
| ------------------------------------- | ---------------------------------------- | -------------------------------------------- |
| `RUNNER_MAX_SLOTS_PER_ORG`            | half of `RUNNER_CONCURRENCY`, at least 1 | BYO steps one organization runs at once      |
| `RUNNER_MAX_BYO_SLOTS`                | `RUNNER_CONCURRENCY` - 1, at least 1     | BYO steps across all organizations           |
| `RUNNER_REMOTE_STEP_MAX_MS`           | 1 hour                                   | Wall-clock time for one BYO step             |
| `RUNNER_AGENT_OP_PICKUP_TIMEOUT_SEC`  | 60                                       | Time for the runner to take an operation     |
| `RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG` | 16                                       | Open long-polls per organization, per API    |
| `ORG_CONCURRENCY_CAP_MAX`             | 4                                        | Concurrency cap ceiling for non-enabled orgs |

A step over its organization's limit goes back to the queue for a few seconds. A step over its time budget is cancelled.

## BYO Fargate

The **AWS Fargate in your account** profile runs each step as an ECS task in your AWS account. Mergecrew assumes a role you create, using an external ID, and never stores AWS keys. Only organizations the deployment has enabled can save this profile.

**What happens per step.** The deployment creates a one-time launch code, assumes your role with `sts:AssumeRole`, and calls `ecs:RunTask` on your task definition. The `runner-agent` in the task trades the code for a token that works only for that step and expires with it, runs the step's commands with the `process` driver, and exits when the step ends.

To set it up:

1. **Save the profile once** with the ARN of the role you're about to create (for example `arn:aws:iam::<your-account>:role/mergecrew-runner`). **Settings → Runner profile → AWS Fargate in your account** then shows your organization's **External ID** and a trust policy snippet. The external ID never changes.
2. **Create the IAM role** with that trust policy. The principal is the AWS account the Mergecrew deployment runs in (ask your operator; for your own deployment it's your account), with an `sts:ExternalId` condition set to your external ID.
3. **Give the role the minimum permissions:** `ecs:RunTask`, `ecs:DescribeTasks`, `ecs:StopTask`; `iam:PassRole` for your task's execution and task roles, with the condition `iam:PassedToService = ecs-tasks.amazonaws.com`; and log writes to your task's log group.
4. **Create a Fargate task definition** (`awsvpc` network mode) with a container **named `runner-agent`** running `ghcr.io/mergecrew/runner-agent:latest` (or a copy in your registry), sized for your builds, logging to a group the role can write to.
5. **Fill in the profile:** role ARN, region, cluster, task definition ARN, subnets, and optionally security groups. Tasks get a public IP; they only need outbound HTTPS to Mergecrew and whatever your builds use.

Check the trust policy from the deployment's environment:

```sh
aws sts assume-role --role-arn arn:aws:iam::<your-account>:role/mergecrew-runner \
  --role-session-name mergecrew-verify --external-id <your-external-id>
```

Compute is billed to your AWS account. Anyone in your account with `ecs:DescribeTasks` can see the one-time code in the task's environment, but it stops working once the agent has redeemed it at startup.

## GitHub Actions runner

The **GitHub Actions in your repo** profile runs each step as a `workflow_dispatch` run in a repo you own, on GitHub-hosted runners (or your own runner labels) billed to your GitHub account.

1. Add this workflow to the repo, for example as `.github/workflows/mergecrew-runner.yml`:

```yaml
name: Mergecrew runner
on:
  workflow_dispatch:
    inputs:
      mergecrewStepId: { required: true, type: string }
      mergecrewAgentToken: { required: true, type: string } # one-time code
      mergecrewApiUrl: { required: true, type: string }
jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 30 # a little above your slowest step
    steps:
      - name: Run mergecrew/runner-agent
        env: # pass inputs through env, never inline in `run:`
          MERGECREW_AGENT_TOKEN: ${{ inputs.mergecrewAgentToken }}
          MERGECREW_API_URL: ${{ inputs.mergecrewApiUrl }}
          MERGECREW_AGENT_NAME: gha-${{ inputs.mergecrewStepId }}
          MERGECREW_AGENT_DRIVER: process
        run: |
          echo "::add-mask::$MERGECREW_AGENT_TOKEN"
          docker run --rm -e MERGECREW_AGENT_TOKEN -e MERGECREW_API_URL \
            -e MERGECREW_AGENT_NAME -e MERGECREW_AGENT_DRIVER \
            ghcr.io/mergecrew/runner-agent:latest
```

2. Create a GitHub personal access token with the `repo` and `workflow` scopes.
3. On **Settings → Runner profile**, choose **GitHub Actions in your repo**, enter the repo (`owner/repo`), the workflow file name and the token, and click **Save**. Mergecrew checks the token can see the repo before saving, and stores it encrypted. Leave the token field blank later to keep the stored one.

Per step, the deployment dispatches the workflow with a one-time code. The agent trades it for a token bound to that step, which expires with the step. Workflow inputs are visible to anyone who can read the repo's Actions runs, so keep the workflow in a repo only trusted people can read.

## Protocol (for debugging)

The runner only executes sandbox operations. The runner service on the deployment runs the step and records its result.

| Endpoint                                                 | Auth                             | Purpose                                                                                                                             |
| -------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/runner-agent/hello`                            | `Bearer <agent token>`           | Checks the token; returns the agent and organization names.                                                                         |
| `POST /v1/runner-agent/poll?timeout=<sec>`               | `Bearer <agent token>`           | Long-polls the organization's queue (max 30 s). Returns `{kind:'idle'}` or `{kind:'job', …}`.                                       |
| `POST /v1/runner-agent/exchange`                         | none (body `{code}`)             | Trades a per-step agent's one-time `mcx_…` code for its token. Works once, within 15 minutes.                                       |
| `POST /v1/runner-agent/sandbox-ops-poll`                 | `Bearer <agent token>`           | Body `{stepId}`. Long-polls the step's operations. Returns `{kind:'idle'}` or `{kind:'op', …}`.                                     |
| `POST /v1/runner-agent/sandbox-ops/:stepId/:opId/result` | `Bearer <agent token>`           | Body `{ok, result?, error?}`. Posts one operation's result.                                                                         |
| `POST /v1/runner-agent/sandbox-ops/:stepId/:op`          | step credential + dispatch token | Used by the runner service to send an operation (`start`, `exec`, `readFile`, `writeFile`, `kill`, `stop`) and wait for its result. |

- **Claims.** The first runner to receive a step's job becomes its claimant. Only it may poll or answer that step's operations.
- **Signed operations.** The API signs every operation with a per-step key (derived from `RUNNER_AGENT_OPS_SIGNING_KEY`, or `JWT_SECRET` when unset). The runner gets the key with the job and runs only operations whose signature, step and age check out, each once.
- **No host paths.** On `start` the runner always uses its own per-run directory and ignores any host path in the request.
- **Per-step agents** (GitHub Actions, BYO Fargate) start with a one-time code instead of a token. The token they get acts only on their step and expires `RUNNER_REMOTE_STEP_MAX_MS` plus 5 minutes after launch, or when the step ends.

## Kubernetes and Fargate drivers (operators)

The built-in runner uses the `docker` driver unless you set `RUNNER_SANDBOX`:

| `RUNNER_SANDBOX`     | Each step runs as                 | Use                                                                                                 |
| -------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------- |
| unset or `docker`    | a container on the runner's host  | The default.                                                                                        |
| `kubernetes` / `k8s` | a Job in a sandbox namespace      | Not supported yet: the runner refuses it at startup.                                                |
| `fargate`            | an ECS task                       | Not supported yet: the runner refuses it at startup.                                                |
| `process`            | commands inside the runner itself | Local development only. Refused in production unless `MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1`. |

> **Not supported yet.** The `kubernetes` and `fargate` drivers don't work yet: their sandboxes don't receive the repository checkout, so an agent's build and test commands wouldn't see the code it reads and edits. The runner exits at startup with `RUNNER_SANDBOX=… is not supported yet`, and `scripts/check-prod-env.sh` fails on them. Use the `docker` driver. The chart, the Terraform module and the settings below stay for when they're supported.

### Kubernetes

Not supported yet (see above).

Install the runner with the chart in `infra/k8s/runner`:

```sh
helm install runner ./infra/k8s/runner --namespace mergecrew-runner --create-namespace \
  --set image.tag=<release tag or commit SHA> \
  --set sandboxNamespace=mergecrew-runners
```

The chart has no default image tag. It creates the sandbox namespace with the `restricted` Pod Security level and a deny-all egress policy, and gives the runner a Role limited to that namespace (Jobs, NetworkPolicies, pod exec and logs). Create the Redis and database Secrets it references yourself.

Each step's Job runs as uid 1001 with a read-only root, no capabilities, `RuntimeDefault` seccomp and no service account token. A per-step NetworkPolicy allows only DNS, plus TCP 80/443 when the project has an egress allowlist; your CNI does any host-level filtering. Finished Jobs are removed after 5 minutes even if the runner died.

| Variable                   | Notes                                                                 |
| -------------------------- | --------------------------------------------------------------------- |
| `RUNNER_K8S_NAMESPACE`     | Required. The sandbox namespace; must differ from the runner's.       |
| `RUNNER_K8S_AUTH`          | `in-cluster` when the runner runs in the cluster; default kubeconfig. |
| `RUNNER_K8S_DEFAULT_IMAGE` | Image for projects without `runner.image`.                            |

### Fargate

Not supported yet (see above).

`infra/terraform/fargate-runner` creates the cluster, task definition, security group (egress limited to `egress_cidrs`) and a task role limited to the SSM channels ECS Exec needs and log writes. Wire its outputs into the runner:

```sh
RUNNER_SANDBOX=fargate
RUNNER_FARGATE_REGION=us-east-1
RUNNER_FARGATE_CLUSTER=mergecrew-runner
RUNNER_FARGATE_TASK_DEFINITION=mergecrew-runner
RUNNER_FARGATE_SUBNETS=subnet-aaa,subnet-bbb
RUNNER_FARGATE_SG=sg-0123456789abcdef0
```

Region, cluster, task definition and subnets are required. Tasks launch in private subnets without a public IP, so they need a NAT route out. Commands run through ECS Exec, which shells out to the AWS CLI v2 and the `session-manager-plugin` on the runner host; the stock runner image doesn't include them. Expect a 30–60 second cold start per step (the runner logs a `fargate.cold_start_ms` metric), so prefer `docker` for short steps.

## Runner workspace images

On the `docker` driver, a step's commands run in a workspace image. A project picks one in `mergecrew.yaml`:

```yaml
runner:
  image: ghcr.io/mergecrew/runner-python:3.14
```

Without `runner.image`, the runner uses `RUNNER_DEFAULT_IMAGE` (unset: `node:26-bookworm-slim`). Set it to `ghcr.io/mergecrew/runner-polyglot:lts` for a maintained default. Language-specific advice is in the [stack guides](stacks/node.md).

| Image                                   | Contents                                                               |
| --------------------------------------- | ---------------------------------------------------------------------- |
| `ghcr.io/mergecrew/runner-node:26`      | Node 26, pnpm, yarn, corepack                                          |
| `ghcr.io/mergecrew/runner-python:3.14`  | Python 3.14, uv, poetry, ruff, mypy, pytest, black                     |
| `ghcr.io/mergecrew/runner-go:1.27`      | Go 1.27, golangci-lint v2                                              |
| `ghcr.io/mergecrew/runner-java:25`      | Temurin 25, Maven, Gradle                                              |
| `ghcr.io/mergecrew/runner-polyglot:lts` | Node 26, Python 3.13 tools, pnpm, yarn; other languages through `mise` |

Every stock image pins its tool versions, publishes for amd64 and arm64, and has no `:latest` tag. Each ships `mise`: if your repo has `.tool-versions` or `.mise.toml`, the runner runs `mise install` at the start of every step, and mise's shims come first on `PATH`, so you can pin language versions without a custom image. The installs live in the sandbox's home directory, which each step starts without; add `~/.local/share/mise` to `cache.paths` to keep them between steps and runs instead of downloading them again.

Each sandbox's root filesystem is read-only. The stock images set `HOME=/home/mergecrew`, a 512 MB tmpfs (as is `/tmp`), so tool caches and user installs land there whatever uid the sandbox runs as.

### Use your own image

Your image has to meet the same contract as the stock ones:

- a `mergecrew` user with uid and gid `1001` (Kubernetes and Fargate sandboxes run as it), but work for any uid: the docker driver runs as the runner's own uid (10003 with `docker-compose.prod.yml`, 1000 on a bring-your-own runner), which may have no `/etc/passwd` entry, so set `ENV HOME=/home/mergecrew`;
- `/workspace` owned by `1001:1001`, mode `0775`;
- `bash`, `git`, `curl`, `ca-certificates`, `tini` on `PATH`, and `tini --` as the entrypoint;
- no writes outside `/workspace`, `/tmp` and `/home/mergecrew` (the root filesystem is read-only);
- no secrets baked in.

Images must come from a registry in `RUNNER_SANDBOX_IMAGE_REGISTRIES` (default `docker.io/library/,ghcr.io/mergecrew/`: official Docker Hub images and the stock images). Prefixes match whole path segments, a bare host allows that whole registry, and `*` allows any image. For `ghcr.io/acme/ci:v3`, add `ghcr.io/acme/`. A step whose image is outside the list fails before anything is pulled.

For a private registry, run `docker login` as the runner's user on the host, or point `DOCKER_CONFIG` at a directory with a `config.json`. Credentials never reach the sandbox.

### Setup commands and caches

```yaml
runner:
  setup:
    - pip install -r requirements.txt
  cache:
    paths: [~/.cache/pip, .pytest_cache]
  resources: { cpu: 2, memory: 4Gi, pids: 512, timeout: 30m }
```

- `setup` runs once per workspace before the first agent step, and again only when the list changes. A failing command stops the chain and the next step retries it.
- `cache.paths` persist between runs of the same project. `~/` means `/home/mergecrew`, relative paths are under `/workspace`. Caches live under `RUNNER_CACHE_ROOT` (default `/var/mergecrew/cache`), per organization and project. Clean them up yourself, for example `find /var/mergecrew/cache -atime +30 -delete`.
- `resources` can ask for less than the operator ceilings, never more. Larger requests are lowered and logged.

| Ceiling                       | Default | Limits                                                         |
| ----------------------------- | ------- | -------------------------------------------------------------- |
| `RUNNER_SANDBOX_MAX_CPU`      | `2`     | CPUs per sandbox                                               |
| `RUNNER_SANDBOX_MAX_MEMORY`   | `2Gi`   | Memory per sandbox                                             |
| `RUNNER_SANDBOX_MAX_PIDS`     | `1024`  | Processes per sandbox                                          |
| `RUNNER_SANDBOX_MAX_TIMEOUT`  | `2h`    | Wall clock per command (a project's `timeout` defaults to 20m) |
| `RUNNER_SANDBOX_MAX_LIFETIME` | `6h`    | How long a sandbox container lives                             |
| `RUNNER_SANDBOX_MAX_DISK`     | `10Gi`  | Workspace size, checked after each command (`0` turns it off)  |
| `RUNNER_WORK_MIN_FREE_DISK`   | `2Gi`   | Free disk kept on the workspace filesystem (`0` turns it off)  |

Sandboxes run outside the runner container's memory limit, so size the host for `RUNNER_CONCURRENCY` × the CPU and memory ceilings.

Building a repo's `.devcontainer/devcontainer.json` is off by default. `MERGECREW_ENABLE_DEVCONTAINER_BUILD=1` turns it on, but it runs tenant Dockerfiles on the host's Docker daemon, so only use it on a runner host dedicated to one tenant. The shipped Docker API proxy refuses image builds anyway.
