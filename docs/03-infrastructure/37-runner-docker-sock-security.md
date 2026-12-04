# Docker socket security for the supervisor

The docker sandbox driver (the default) needs the Docker API: the supervisor (`apps/runner`) creates one container per step and runs build commands in it with `docker exec`. Raw access to that API is root on the host, so [`docker-compose.prod.yml`](../../docker-compose.prod.yml) never mounts `/var/run/docker.sock` into the runner. The runner talks to a restricted API proxy instead. This page describes what that proxy enforces, what the driver enforces on top, and further options.

## Why the runner doesn't get the socket

The Docker Engine API has no fine-grained authorization: a client that can reach the socket can create containers with any flags and any host mounts. Access to the socket is therefore equivalent to root on the host, and Docker's own documentation treats it that way. The runner sits closest to code the agents write and run, so it gets a restricted proxy instead. The design is recorded in [ADR-0011](../adrs/0011-docker-api-proxy.md).

## What ships: a restricted Docker API proxy

The `docker-proxy` service runs [`wollomatic/socket-proxy`](https://github.com/wollomatic/socket-proxy), pinned by digest. It is the only container that mounts the socket. The runner sets `DOCKER_HOST=tcp://docker-proxy:2375` and reaches it over the `docker-api` network. That network is `internal: true`, and only the runner and the proxy join it. The proxy also accepts connections from the `runner` service only (`-allowfrom=runner`). It runs as `nobody` plus the socket's group (`DOCKER_GID`), with no capabilities and a read-only filesystem.

The driver addresses every sandbox by name, `mergecrew-<run uuid>-<8 hex>`, never by container id. It creates the container with `docker create --name` and then starts it with `docker start <name>` (rather than `docker run`, which starts it by id). That lets the proxy tell sandboxes apart from every other container on the host, on every per-container call.

The runner never lists containers. The driver records each sandbox's name in `<RUNNER_WORKSPACE_ROOT>/.sandboxes/` when it creates it and deletes the record when the sandbox is removed; the orphan sweep inspects those names only. Sandboxes are created with `--rm`, so one whose keep-alive ran out removes itself even if no runner is left to do it.

### Which layer enforces what

| Rule                                                                                                             | Enforced by                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Only the API calls the driver needs: ping/version, create, start, exec, inspect, kill, remove, image pull        | Proxy (method + path allowlist; everything else returns 403 / 405)                         |
| No container list: the runner can't see which other containers run on the host                                   | Proxy (`GET /containers/json` is not allowed)                                              |
| Start, exec, inspect, kill and remove name a sandbox container; a bare container id or any other name is refused | Proxy (name pattern in every per-container rule) and driver                                |
| No image builds, volumes, networks, swarm, plugins, system endpoints                                             | Proxy                                                                                      |
| Bind-mount sources only under `/var/mergecrew/work` or `/var/mergecrew/cache`                                    | Proxy (`-allowbindmountfrom`; also refuses `VolumesFrom`) and driver (normalised, no `..`) |
| No `--privileged`, no added capabilities, no devices, no host pid / ipc / uts / userns, no `--mount`             | Driver (flag allowlist in `run-args-policy.ts`, before any API call)                       |
| Network is `none` or the operator's egress network, never `host` / `container:`                                  | Driver                                                                                     |
| Non-root numeric `--user`, `--read-only`, `--cap-drop ALL`, `no-new-privileges` present                          | Driver                                                                                     |
| Image reference is a plain image reference (no leading `-`, no spaces)                                           | Driver                                                                                     |
| Images only from allowed registries (`RUNNER_SANDBOX_IMAGE_REGISTRIES`), whatever the tag or digest              | Driver (before any API call, so before any pull); see below                                |
| Resource ceilings (pids, per-command timeout, container lifetime, workspace size, free disk)                     | Driver (`RUNNER_SANDBOX_MAX_*`, `RUNNER_WORK_MIN_FREE_DISK`)                               |

### What the proxy can't check

The proxy matches the method and the request **path** only, never the query string or (apart from bind mounts) the body. That decides two rules:

- **Container list.** A label or name filter for `GET /containers/json` travels in the query string, so the proxy can't require one. The endpoint is not allowed at all instead, and the driver keeps its own record of the sandboxes it created (above). The cost: sandboxes created before that record existed, or whose record was deleted by hand, are not swept; they stop when their keep-alive runs out (`RUNNER_SANDBOX_MAX_LIFETIME`) and `--rm` removes them.
- **Image pulls.** `POST /images/create` names the image in its query string (`fromImage`, `tag`), so the proxy can't restrict pulls to a registry. The driver checks the image against `RUNNER_SANDBOX_IMAGE_REGISTRIES` before it creates the container, and the `docker` CLI only pulls when a create finds the image missing. The check resolves the reference the way Docker does (`node` is `docker.io/library/node`, `index.docker.io` is `docker.io`, the registry host is case-insensitive) and compares the repository only, so no tag or digest changes the verdict. At the proxy, the registry rule is the driver's alone: the proxy allows pulls but no image build, push, load or tag.

Per-container rules also allow `/exec/<64 hex>` for `docker exec`. An exec id is not a container id: the daemon generates it when `POST /containers/<sandbox name>/exec` creates the exec instance, so it only ever refers to a command in a sandbox.

`packages/sandbox-driver/test/docker-proxy-policy.spec.ts` evaluates the allowlist in `docker-compose.prod.yml` the way the proxy does and checks that the driver's calls pass and the refused ones don't.

Daemon-level enforcement of the container-create rules is planned. To add it today, use one of:

- a daemon-side authorization plugin, for example an OPA `authz` policy that rejects `Privileged`, `CapAdd`, `Devices`, host namespaces and other binds;
- rootless Docker (Mitigation 2 below);
- gVisor for the sandboxes (Mitigation 3 below);
- a separate sandbox host.

### Devcontainer builds

`MERGECREW_ENABLE_DEVCONTAINER_BUILD=1` needs `docker build`, which the proxy refuses. Leave it unset with this compose file, or add the build endpoints deliberately on a dedicated single-tenant host.

## Mitigation 2 — rootless docker (strongest)

[Docker rootless mode](https://docs.docker.com/engine/security/rootless/) runs the daemon as an unprivileged user (the one that owns the deploy), not root. Access to the daemon then carries that user's privileges, not root's.

```sh
# On Ubuntu, with Docker's apt repository (see the self-host runbook):
sudo apt-get install -y docker-ce-rootless-extras uidmap
# Drop the system daemon if you want only the rootless path.
sudo systemctl disable --now docker.service docker.socket
# Bootstrap rootless as the deploy user (not root).
dockerd-rootless-setuptool.sh install
# The socket now lives at $XDG_RUNTIME_DIR/docker.sock (per-user).
```

**Caveats.**

- Requires **cgroups v2**. Ubuntu 22.04 and later use cgroups v2 by default — verify with `stat -fc %T /sys/fs/cgroup` → `cgroup2fs`. Ubuntu 24.04 also restricts unprivileged user namespaces through AppArmor; `dockerd-rootless-setuptool.sh` prints the AppArmor profile to install if that blocks it.
- Networking goes through **slirp4netns**, which has measurable throughput overhead (~10-20% on small packets). Usually irrelevant for build-step traffic; relevant if you're shipping large artifacts through skills.
- Cannot use `--network=host` (no shared host netns); not relevant for mergecrew sandboxes since we use `--network none` by default and a project-specific egress network when allowlisted.
- The `docker-proxy` service's socket mount in `docker-compose.prod.yml` needs to point at the per-user socket path: `${XDG_RUNTIME_DIR}/docker.sock:/var/run/docker.sock`.

## Mitigation 3 — harden the sandbox runtime (layered defense)

Even with the socket exposed, the per-step sandboxes themselves can be double-isolated by switching their OCI runtime from `runc` to a hardened alternative:

```sh
# In .env:
RUNNER_OCI_RUNTIME=runsc        # gVisor — userspace kernel, syscall sandbox
# or
RUNNER_OCI_RUNTIME=sysbox-runc  # nested-container-friendly, stronger uid mapping
```

The driver passes this through unchanged (`packages/sandbox-driver/src/docker-driver.ts` `--runtime`).

- **gVisor** (`runsc`): syscalls inside the sandbox are intercepted by a Go-implemented userspace kernel. A kernel exploit inside the sandbox sees gVisor's surface, not Linux's. Tradeoff: ~5-20% syscall overhead, some syscalls unsupported (rarely matters for build steps). [Install guide](https://gvisor.dev/docs/user_guide/install/) (apt repository for Ubuntu).
- **sysbox-runc**: lets the sandbox itself spawn nested containers safely (useful if a build step needs `docker build` inside). Slightly heavier than `runc` but with proper uid namespacing.

It adds a second boundary between a sandbox and the host kernel. Combine it with the proxy and Mitigation 2 for defense in depth.

## Recommendations by deployment shape

| Deployment                                                      | Recommended hardening                                                                                                      |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Any `docker-compose.prod.yml` deploy                            | The shipped Docker API proxy plus the driver checks (default).                                                             |
| Multi-tenant signups, or code you don't fully trust             | + Mitigation 3 (gVisor on sandboxes), and keep the host kernel patched.                                                    |
| Multi-operator, or external untrusted users beyond the org gate | + a daemon authorization plugin or Mitigation 2 (rootless docker), so privileged creates are refused by the daemon itself. |
| Regulated (PCI / HIPAA / FedRAMP-adjacent)                      | Mitigation 2 (rootless docker) **as the default**, plus 3. Document in your compliance posture.                            |

## Verification

```sh
docker exec mergecrew-runner sh -c 'echo $DOCKER_HOST'
# → tcp://docker-proxy:2375
docker exec mergecrew-runner docker version            # works through the proxy
docker exec mergecrew-runner docker ps 2>&1 | tail -1   # refused (403): no container list
docker exec mergecrew-runner docker volume ls 2>&1      # refused (403)
docker exec mergecrew-runner docker inspect mergecrew-api 2>&1 | tail -1   # refused (403)
docker exec mergecrew-runner docker start mergecrew-api 2>&1 | tail -1     # refused (403)
docker exec mergecrew-runner docker create -v /:/h alpine true 2>&1 | tail -1   # refused: bind mount restriction

# Mitigation 2 — rootless
ps -ef | grep dockerd | grep -v root      # daemon runs as the deploy user
docker info | grep -i rootless            # → "rootless: true"

# Mitigation 3 — gVisor on sandboxes
# Trigger a run, then on the host:
docker inspect <mergecrew-runId-*> | jq '.[].HostConfig.Runtime'
# → "runsc"
```

## See also

- EPIC [#828](https://github.com/mergecrew/mergecrew/issues/828) — wiring the supervisor for DooD.
- [`16-self-host-runbook.md` § Deploy to AWS EC2](16-self-host-runbook.md#deploy-ec2) — the green-field recipe that links back here.
- [`13-runner-isolation.md`](../02-architecture/13-runner-isolation.md) — how a step runs, end to end.
- [ADR-0011](../adrs/0011-docker-api-proxy.md) — why a proxy.
- [`23-runner-network-policy.md`](23-runner-network-policy.md) — per-project egress allowlist (orthogonal to socket exposure; combines well with the proxy mitigation).
