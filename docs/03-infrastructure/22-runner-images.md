# Runner workspace images

The runner has two distinct sets of Docker images:

1. **Supervisor images** (`infra/docker/Dockerfile.*`) — the long-running services (api / orchestrator / runner / worker-cron / web). Built on the host by `scripts/deploy.sh` for the [single-VM deploy](19-vm-deploy.md), or built and pushed by `deploy-services.yml` for ECS. Only the runner supervisor image's [full vs slim variants](#runner-supervisor-image-full-vs-slim) are covered here.
2. **Workspace images** (`infra/images/runner-*/`) — the *per-run* containers the docker `SandboxDriver` (#557) launches for each agent step. The rest of this doc is about those.

With the docker driver (the default), every `runner.step.instance` job runs its agent's build and shell commands (`build.*`, `repo.git.*`) inside one of these images. The supervisor process never executes user-derived shell. How the sandbox is started and stopped is in [runner isolation](../02-architecture/13-runner-isolation.md#the-docker-driver).

## Available images

| Image                                   | Stack                                                                                                                                             | Source                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `ghcr.io/mergecrew/runner-node:26`      | Node 26 (+ corepack, yarn classic)                                                                                                                | `infra/images/runner-node/Dockerfile`     |
| `ghcr.io/mergecrew/runner-python:3.14`  | Python 3.14 + uv + poetry + ruff + mypy + pytest + black                                                                                          | `infra/images/runner-python/Dockerfile`   |
| `ghcr.io/mergecrew/runner-go:1.27`      | Go 1.27 + golangci-lint v2                                                                                                                        | `infra/images/runner-go/Dockerfile`       |
| `ghcr.io/mergecrew/runner-java:25`      | Temurin 25 (LTS) + Maven 3.10 + Gradle 9                                                                                                          | `infra/images/runner-java/Dockerfile`     |
| `ghcr.io/mergecrew/runner-polyglot:lts` | Node 26 + Python 3.13 (uv / poetry / ruff / mypy / pytest) + corepack + pnpm + yarn preinstalled; Go / Java available via mise + `.tool-versions` | `infra/images/runner-polyglot/Dockerfile` |

`runner-polyglot:lts` is the documented default image wherever one is needed and nothing more specific applies (`RUNNER_DEFAULT_IMAGE`, `RUNNER_K8S_DEFAULT_IMAGE`, the Kubernetes and Fargate examples). No runner image publishes a `:latest` tag.

**Versions are pinned.** Each Dockerfile pins its base image to a release tag (`golang:1.27.4-trixie`, `python:3.14.10-slim-trixie`, `eclipse-temurin:25.0.5.1_2-jdk-noble`, `debian:trixie-20261123-slim`) and every tool it installs: Python tools with `==` versions, pnpm / yarn with exact versions, and mise, golangci-lint, Maven and Gradle as release downloads checked against a SHA-256 / SHA-512 kept next to the version `ARG`. To bump a tool, change the version and its checksum(s) together; the release's checksum file lists them. Older tags (`runner-python:3.12`, `runner-go:1.22`, `runner-java:21`) stay in the registry but are no longer rebuilt.

**golangci-lint v2.** `runner-go` ships golangci-lint v2, which reads a new config format. A repo with a v1 `.golangci.yml` should run `golangci-lint migrate`, or pin v1 for now with `golangci-lint 1.64.8` in `.tool-versions` (mise installs it).

## The contract every workspace image must meet

These are checked in CI; an image build that violates any of them fails to publish.

- **Non-root user.** A user `mergecrew` with uid/gid `1001`. The driver always passes `--user` with the sandbox uid, so root inside the image is never used. The docker driver uses the runner's own uid and gid (10003 in `docker-compose.prod.yml`, which owns the host workspace), or `1001:1001` when the runner runs as root; Kubernetes and Fargate sandboxes use `1001`. Images must therefore work for a uid that may have no `/etc/passwd` entry; the writable places are `/workspace` (the bind-mounted workspace) and the tmpfs mounts at `/tmp` and `/home/mergecrew`.
- **`/workspace` exists.** Owned by `1001:1001`, mode `0775`. The driver bind-mounts the host workspace here.
- **Required tools.** `bash`, `git`, `curl`, `ca-certificates`, `tini`, and `mise` are present on `$PATH`. Build skills assume `git`; `tini` reaps zombies under the driver's sleep-loop entrypoint; `mise` (#568) honors `.tool-versions`.
- **No secrets.** The image cannot ship a `.npmrc` with a token, an SSH key, a service-account JSON, etc. The CI build runs in a clean env. A sandbox starts from an environment allowlist, and the supervisor's own secrets never reach it.
- **Read-only-root tolerant.** The driver mounts `/` read-only and provides tmpfs at `/tmp` and `/home/mergecrew`. The image must run without writing outside those mounts and `/workspace`.
- **Size.** Per-image budgets are enforced in CI:
  - `runner-node` ≤ 250 MB compressed
  - `runner-python` / `runner-go` / `runner-java` ≤ 800 MB compressed
  - `runner-polyglot` ≤ 1.5 GB compressed
- **Entrypoint is `tini --`.** The driver overrides `CMD` with `sleep <lifetime>` (`RUNNER_SANDBOX_MAX_LIFETIME`) so multiple `docker exec`s share one container, and the container ends on its own if it is ever left behind.

## Publishing

`.github/workflows/publish-runner-images.yml` publishes images to `ghcr.io/mergecrew/runner-*`. Triggers:

- **Push to `main`** that touches `infra/images/runner-node/**` → publishes the rolling major-version tag (`:26`) and an immutable sha-pinned tag (`:26-<short-sha>`).
- **Tag `runner-node-v*`** → publishes the specific version (`runner-node-v26.1.0` → `:26.1.0`) plus the rolling major (`:26`). Use this for intentional releases.
- **Manual `workflow_dispatch`** → republish with a chosen tag (e.g. `edge`, `next`).

The job runs five contract checks before declaring success:

1. Required tools are present.
2. The default user is uid 1001.
3. `/workspace` is writable as uid 1001.
4. Compressed size is within budget.
5. The build succeeded on both `linux/amd64` and `linux/arm64` (the driver runs on whatever the host architecture is; Apple Silicon dev machines and most AWS Graviton hosts need arm64).

## Default image used by the driver

`DockerDriver` resolves the image to use in this order:

1. **`.devcontainer/devcontainer.json` in the project repo (#570) — disabled by default.** Building a devcontainer runs the tenant's Dockerfile on the supervisor host's Docker daemon, with network access during `RUN` steps. **This is unsafe on any host shared between tenants or with the control plane.** It only runs when the operator sets `MERGECREW_ENABLE_DEVCONTAINER_BUILD=1`, which should be limited to dedicated single-tenant runner hosts. When enabled, the supervisor runs the `@devcontainers/cli` version pinned in the runner's lockfile (no `npx -y`), with a minimal environment; it rejects configs that use `runArgs`, `mounts`, `privileged`, `capAdd`, `securityOpt`, `workspaceMount`, `initializeCommand`, `dockerComposeFile`, `build.options` or network settings, and any build context or Dockerfile outside the workspace. Images are tagged and cached per organization, keyed by a hash of the full build context, so two organizations never share an image. Failures and rejections fall back transparently to the next step.
2. `SandboxStartOpts.image` from `mergecrew.yaml` `runner.image` (#559).
3. `RUNNER_DEFAULT_IMAGE` env on the supervisor.
4. The hard-coded fallback `node:20-bookworm-slim`. Set `RUNNER_DEFAULT_IMAGE` (`.env.example` suggests `ghcr.io/mergecrew/runner-polyglot:lts`) so projects without a `runner.image` get a maintained stock image.

## Workspace ownership (host side)

The driver bind-mounts the step's host workspace at `/workspace` and runs the container as the sandbox uid, so that uid must own the workspace. `docker-compose.prod.yml` makes this hold without a chown at run time: the runner and its sandboxes share uid 10003, and the one-shot `prepare-volumes` service gives `/var/mergecrew/work` and `/var/mergecrew/cache` to 10003 before the runner starts. The runner itself has no `CAP_CHOWN`.

Outside that compose file, one of these must hold:

1. **Same uid.** Run the supervisor as a non-root uid that owns the workspace and cache roots. The docker driver runs sandboxes as that same uid and gid.
2. **Rootless Docker with user-namespace remapping.** The sandbox uid maps to a host uid the supervisor already owns.
3. **External preparation.** The operator owns the workspace dir at the sandbox uid from the start (e.g., a systemd `User=` or a provisioning step).

If ownership is wrong, the driver logs a warning and builds inside the sandbox fail with `EACCES` on writes (`packages/sandbox-driver/src/workspace-prep.ts`).

## Building locally

```sh
docker build -t mergecrew/runner-node:dev infra/images/runner-node
docker run --rm -it --user 1001:1001 mergecrew/runner-node:dev sh -c 'id && command -v git mise'
```

The CI contract checks above are reasonable smoke tests to run locally.

## BYO images (#571)

A project can replace the stock image entirely with `mergecrew.yaml`:

```yaml
runner:
  image: ghcr.io/acme/internal-ci:v3
```

### Contract

The supervisor probes the image on first use and fails the step with `config_invalid` if any of these are missing:

- **uid 1001** is the default user. `docker run <image> id -u` returns `1001`.
- **`/workspace`** exists and is writable by uid 1001.
- **`bash`, `git`, `tini`** are present on `$PATH`.

The probe runs once per (image, supervisor) — successful probes are cached on the host. Violations surface as a structured list in the step's failureReason field so operators see the exact gap rather than a downstream EACCES.

Minimum-viable BYO Dockerfile (matching the contract):

```dockerfile
FROM your-base-image
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 1001 mergecrew \
 && useradd --system --uid 1001 --gid 1001 \
       --no-create-home --shell /bin/bash mergecrew \
 && mkdir -p /workspace \
 && chown 1001:1001 /workspace \
 && chmod 0775 /workspace
USER mergecrew
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash"]
```

### Allowed registries

The docker driver only starts a project image from the registries or repository prefixes in `RUNNER_SANDBOX_IMAGE_REGISTRIES`. The default is `docker.io/library/,ghcr.io/mergecrew/`: official Docker Hub images (`node:22`, `python:3.13-slim`, ...) and the stock Mergecrew images. A reference without a registry is resolved the way Docker resolves it, so `node:22` means `docker.io/library/node:22` and `acme/ci` means `docker.io/acme/ci`. Prefixes match whole path segments. A bare host such as `registry.example.com` allows every repository on that registry, and `*` allows any image. `RUNNER_DEFAULT_IMAGE` is always allowed. A step whose `runner.image` is outside the list fails before any image is pulled. For the example above, add `ghcr.io/acme/` to the list.

### Sandbox ceilings

A project's `runner.resources` can ask for less than the operator ceilings, never more. The driver lowers the request and logs `sandbox.resources_clamped`.

| Variable                      | Default | Applies to                                                                                                                                                |
| ----------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RUNNER_SANDBOX_MAX_PIDS`     | `1024`  | processes per sandbox                                                                                                                                     |
| `RUNNER_SANDBOX_MAX_TIMEOUT`  | `2h`    | wall clock per command (`runner.resources.timeout`, default 20m, is enforced on every command)                                                            |
| `RUNNER_SANDBOX_MAX_LIFETIME` | `6h`    | how long a sandbox container lives. Its keep-alive process exits after that, and the orphan sweep force-removes sandboxes still running 15 minutes later. |
| `RUNNER_SANDBOX_MAX_DISK`     | `10Gi`  | workspace size, checked after each command. Above it the sandbox stops and later commands fail with the reason.                                           |
| `RUNNER_WORK_MIN_FREE_DISK`   | `2Gi`   | free space on the workspace filesystem, checked every 5 s while a command runs. Below it the sandbox is stopped.                                          |

`0` turns either disk guard off. Put `/var/mergecrew` on its own filesystem, or give it a quota, if builds must never compete with Postgres or Redis for disk.

The orphan sweep runs at startup and then every 15 minutes. Every sandbox a step starts is stopped when the step ends, including when the step fails with an error.

### Private registry credentials

The docker driver uses the supervisor host's `~/.docker/config.json` for `docker pull` authentication. Two routes:

1. **Operator-managed `docker login`.** Run `docker login ghcr.io` (or your registry) as the supervisor user before the first run uses the image. Credentials persist in the supervisor's home; the per-run sandbox never sees them.
2. **`DOCKER_CONFIG` env on the supervisor.** Point at a directory containing a pre-populated `config.json`. Useful for k8s deploys that mount the docker config from a Secret.

The supervisor's `RUNNER_DOCKER_BIN` env (`docker` or `podman`) is honored by both routes. **No private-registry credentials are ever passed to the per-run sandbox** — the pull happens on the host, the run inherits the resulting layer cache only.

A first-class `ProjectSecret` of kind `registry_credentials` (with a UI form) is a follow-up — until then the operator-managed `docker login` is the path.

## Setup script + cache paths (#572)

Two extra fields on the project's `runner` block run between workspace bootstrap and the first agent step:

```yaml
# mergecrew.yaml
runner:
  setup:
    - "pip install -r requirements.txt"
    - "pip install -e .[dev]"
  cache:
    paths:
      - ~/.cache/pip
      - .pytest_cache
```

**`runner.setup`.** Shell commands the supervisor runs once per workspace (via the SandboxDriver). Sentinel-deduped on the SHA-256 of the command list — same setup re-running across steps is free; editing the list bumps the sentinel. On the first non-zero exit the supervisor stops the chain and writes no sentinel, so the next step retries.

**`runner.cache.paths`.** In-container paths that should persist across runs in the same project. Each path becomes a `--volume` mount onto a host directory tagged `{cache_root}/{organization_id}/{project_id}/<path-slug>`. Resolution rules:

- `~/path` → `/home/mergecrew/path`
- `/abs/path` → kept verbatim
- `relative/path` → `/workspace/relative/path`

Common entries: `~/.cache/pip`, `~/.npm`, `~/.cache/uv`, `~/.m2`, `~/.gradle`, `~/.cargo`, `~/go/pkg/mod`, `.pytest_cache`.

Cache root is `/var/mergecrew/cache/` by default; override via `RUNNER_CACHE_ROOT`. **Caches never cross tenant boundaries** — the host directories are tagged by org+project. GC is operator-managed in V1 (`find /var/mergecrew/cache -atime +30 -delete`); a first-class TTL is a follow-up.

The project-settings UI form for these two fields is a deferred follow-up — until it ships, operators edit `mergecrew.yaml` directly.

## Honoring `.tool-versions` / `.mise.toml`

Every stock image ships `mise` (the [polyglot tool-version manager](https://mise.jdx.dev)). When the cloned repo contains `.tool-versions` (asdf/mise format) or `.mise.toml` in the workspace root, the supervisor runs `mise install` once per workspace before the first agent step. Pin a specific Node / Python / Go / Java / Ruby / Rust version without rebuilding the image:

```
# .tool-versions
nodejs 20.10.0
python 3.11.7
go 1.22.1
```

The supervisor writes a sentinel file `.mergecrew-mise-installed` keyed by the SHA-256 of whichever version-file drove the install. Subsequent steps in the same run skip the re-install; editing `.tool-versions` mid-run invalidates the sentinel and forces a re-install on the next step.

Use a custom `runner.image` only when you need a tool `mise` doesn't manage, or a binary preinstalled for cold-start reasons.

## Extending an image (Phase 2 follow-up)

Custom images that don't ship `mise` are tolerated — the supervisor logs `mise not available in sandbox image; skipping .tool-versions install` and continues. Operators using `runner.image` to a non-mergecrew base must install their own toolchain.

## Runner supervisor image: full vs slim
<a id="runner-supervisor-image-full-vs-slim"></a>

`infra/docker/Dockerfile.runner` builds the runner supervisor in two variants:

| Target              | Base                                                                         | Use with                                                     | Image tag                             |
| ------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------- |
| `runtime` (default) | `node:26-bookworm` (full: python3, make, gcc/g++, curl, openssh-client, ...) | every `RUNNER_SANDBOX` mode, including `process` (local development only) | `ghcr.io/mergecrew/runner:<tag>`      |
| `runtime-slim`      | `node:26-bookworm-slim` + `git`, `ca-certificates`, `gosu`, `docker` CLI     | `RUNNER_SANDBOX=docker` (or `kubernetes` / `fargate`) only   | `ghcr.io/mergecrew/runner:<tag>-slim` |

With `RUNNER_SANDBOX=process` build and test commands run inside the runner container, so they need the full image's toolchain. With a container sandbox driver they run in the workspace images above, and the supervisor process itself only executes:

- `node` (the runner);
- `git` over HTTPS (workspace clone / fetch / commit / push; SSH transports are disabled by the hardened git wrapper);
- `docker` CLI against the Docker API proxies (`DockerDriver`; `DOCKER_HOST=tcp://docker-policy:2375` with `docker-compose.prod.yml`);
- the entrypoint's `gosu`, `stat`, `getent`, `addgroup`, `adduser`.

The slim image is well under half the size (about 0.6 GB unpacked, against about 1.4 GB for the full one). It sets `MERGECREW_RUNNER_IMAGE_VARIANT=slim`, and the runner exits at startup with a clear error if it is started with `RUNNER_SANDBOX` unset or `process`, rather than failing mid-run on a missing compiler.

Build it locally:

```sh
docker build -f infra/docker/Dockerfile.runner --target runtime-slim -t mergecrew-local/runner:slim .
```

**Why the full image stays large.** The other service images are each well under 600 MB unpacked (#929), and so is `runtime-slim`. The full `runtime` target is not, by design. About 1.1 GB of it is the `node:<version>-bookworm` base: the Debian `buildpack-deps` toolchain (gcc/g++, make, python3, the common `-dev` libraries, ...) that process-mode builds and tests run with. A curated subset would still be several hundred MB, and it would break whichever project needed the part that was left out. The runner's own code and dependencies are about 0.2 GB of the image. If disk or pull time matter, run a container sandbox driver with `runtime-slim`, where build tooling lives in the per-run workspace images instead.

With `docker-compose.prod.yml`, set `RUNNER_IMAGE_VARIANT=slim` (together with `RUNNER_SANDBOX=docker`) in `.env`. Compose then builds the `runtime-slim` target and uses the `<tag>-slim` image (`ghcr.io/mergecrew/runner:${MERGECREW_TAG}-slim`). `scripts/check-prod-env.sh` rejects `RUNNER_IMAGE_VARIANT=slim` without a container sandbox driver before a deploy touches anything. `scripts/deploy.sh` builds that target on the host ([VM deploy](19-vm-deploy.md)). Unset it to go back to the full image.

## Refs

- Parent EPIC: #555
- [Runner isolation § Image strategy](../02-architecture/13-runner-isolation.md#image-strategy) and [§ Tooling install](../02-architecture/13-runner-isolation.md#tooling-install)
- Driver: `packages/sandbox-driver/src/docker-driver.ts` (#557)
- Tracking: #558 (this image), #567 (other stacks), #568 (mise + .tool-versions), #571 (BYO)
