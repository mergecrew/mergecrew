# Docker socket security for the supervisor

The docker sandbox driver (the default) needs the Docker API: the supervisor (`apps/runner`) creates one container per step and runs build commands in it with `docker exec`. Raw access to that API is root on the host, so [`docker-compose.prod.yml`](../../docker-compose.prod.yml) never mounts `/var/run/docker.sock` into the runner. The runner talks to two proxies instead: a policy proxy that checks what each container create and image pull asks for, and a path proxy that holds the socket. This page describes what each enforces, what the driver enforces on top, and further options.

## Why the runner doesn't get the socket

The Docker Engine API has no fine-grained authorization: a client that can reach the socket can create containers with any flags and any host mounts. Access to the socket is therefore equivalent to root on the host, and Docker's own documentation treats it that way. The runner sits closest to code the agents write and run, so it gets restricted proxies instead. The design is recorded in [ADR-0011](../adrs/0011-docker-api-proxy.md) (path proxy) and [ADR-0012](../adrs/0012-docker-policy-proxy.md) (policy proxy).

## What ships: two Docker API proxies

```
runner ──docker-api──▶ docker-policy ──docker-upstream──▶ docker-proxy ──▶ /var/run/docker.sock
```

- **`docker-policy`** (`apps/docker-policy-proxy`) is the runner's `DOCKER_HOST` (`tcp://docker-policy:2375`). It parses every container create body and image pull query and refuses anything outside the sandbox policy, then forwards the request. It holds no socket, runs as uid 10005 with no capabilities, a read-only root and no volumes, and accepts connections from the `runner` service only.
- **`docker-proxy`** runs [`wollomatic/socket-proxy`](https://github.com/wollomatic/socket-proxy), pinned by digest. It is the only container that mounts the socket, and it allows only the method and path pairs the driver uses. It accepts connections from `docker-policy` only (`-allowfrom=docker-policy`) and runs as `nobody` plus the socket's group (`DOCKER_GID`), with no capabilities and a read-only filesystem.

Both networks are `internal: true` and have exactly two members: `docker-api` has the runner and `docker-policy`, `docker-upstream` has `docker-policy` and `docker-proxy`. The runner can't reach `docker-proxy` directly.

The driver addresses every sandbox by name, `mergecrew-<run uuid>-<8 hex>`, never by container id. It creates the container with `docker create --name` and then starts it with `docker start <name>` (rather than `docker run`, which starts it by id). That lets the proxies tell sandboxes apart from every other container on the host: `docker-policy` requires the name on create, and `docker-proxy` requires it on every per-container call.

The runner never lists containers. The driver records each sandbox's name in `<RUNNER_WORKSPACE_ROOT>/.sandboxes/` when it creates it and deletes the record when the sandbox is removed; the orphan sweep inspects those names only. Sandboxes are created with `--rm`, so one whose keep-alive ran out removes itself even if no runner is left to do it.

### Which layer enforces what

| Rule                                                                                                                                                 | Enforced by                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Only the API calls the driver needs: ping/version, create, start, exec, inspect, kill, remove, attach, wait, logs, image pull                        | `docker-proxy` (method + path allowlist; everything else returns 403 / 405)       |
| No container list: the runner can't see which other containers run on the host                                                                       | `docker-proxy` (`GET /containers/json` is not allowed)                            |
| Every per-container call names a sandbox container; a bare container id or any other name is refused                                                 | `docker-proxy` (name pattern in every per-container rule) and driver              |
| A container create names a sandbox container                                                                                                         | `docker-policy`                                                                   |
| No image builds, volumes, networks, swarm, plugins, system endpoints                                                                                 | `docker-proxy`                                                                    |
| Bind-mount sources only below `/var/mergecrew/work` or `/var/mergecrew/cache` (never the whole tree), normalised, mode `ro` or `rw`                  | `docker-policy` (below), `docker-proxy` (`-allowbindmountfrom`, under) and driver |
| No privileged mode, added capabilities, devices, device rules or requests, `--mount`, volumes-from, anonymous volumes, port bindings                 | `docker-policy` and driver                                                        |
| No host or container pid / ipc / uts / userns / cgroup namespaces                                                                                    | `docker-policy` and driver                                                        |
| Security options: `no-new-privileges` only (no `seccomp=`, `apparmor=`, `label=`, `systempaths=`)                                                    | `docker-policy` and driver                                                        |
| User is the runner's own non-root uid:gid; read-only root; `CapDrop: ALL`; `no-new-privileges`                                                       | `docker-policy` (exact uid:gid) and driver (non-root numeric)                     |
| Network is `none` or the operator's egress network, never `host` / `bridge` / `container:`                                                           | `docker-policy` and driver                                                        |
| OCI runtime is `RUNNER_OCI_RUNTIME` (or the daemon default when unset); no cgroup parent, sysctls, log driver, restart policy                        | `docker-policy`                                                                   |
| cpu, memory and pids set and within `RUNNER_SANDBOX_MAX_CPU` / `_MEMORY` / `_PIDS`; each tmpfs sized, ≤ 1 GiB; `/dev/shm` ≤ 64 MiB; `nofile` ≤ 65536 | `docker-policy` and driver (clamps)                                               |
| Image reference is a plain image reference, not an image id                                                                                          | `docker-policy` and driver                                                        |
| Images only from allowed registries (`RUNNER_SANDBOX_IMAGE_REGISTRIES`, or `RUNNER_DEFAULT_IMAGE`), whatever the tag or digest                       | `docker-policy` (create and pull) and driver (before any API call); see below     |
| Per-command timeout, container lifetime, workspace size, free disk                                                                                   | Driver (`RUNNER_SANDBOX_MAX_*`, `RUNNER_WORK_MIN_FREE_DISK`)                      |

### How `docker-policy` checks a create

The create body is parsed (at most 256 KiB; compressed bodies are refused) and checked field by field against an explicit list of every field the Docker API defines. Most fields may only hold their default value. A field the list doesn't know may appear only with a zero value (`null`, `false`, `0`, `""`), the same as leaving it out, so a newer docker CLI that sets a new field is refused with an error that names it. Keys must match exactly: the daemon reads JSON keys case-insensitively, so a key that differs from a known one only in case is refused. The validated object is what gets forwarded, with a canonical query string (`name`, `platform`), so the daemon sees exactly what was checked.

Paths must be in canonical form (no percent-encoding, empty or dot segments), so the path `docker-policy` matches is the path `docker-proxy` and the daemon see. A request that can't be parsed, is too large or fails the policy, and any internal error, gets a Docker-style JSON error (`Error response from daemon: sandbox policy: HostConfig.Privileged: ...`), and the request never reaches `docker-proxy`.

### Image pulls

`POST /images/create` names the image in its query string (`fromImage`, `tag`), which `docker-proxy` doesn't read. `docker-policy` accepts only `fromImage`, `tag` and `platform`, each once (no imports from a URL or the request body), and checks the image against `RUNNER_SANDBOX_IMAGE_REGISTRIES`. The driver runs the same check before it creates the container, and the `docker` CLI only pulls when a create finds the image missing. Both resolve the reference the way Docker does (`node` is `docker.io/library/node`, `index.docker.io` is `docker.io`, the registry host is case-insensitive) with the same functions (`@mergecrew/sandbox-driver/policy`), and compare the repository only, so no tag or digest changes the verdict.

Before a pull the docker CLI asks `GET /info` for the default registry. `docker-policy` answers that itself with `{"IndexServerAddress": "https://index.docker.io/v1/"}` and nothing else; the request never reaches the daemon, so no host or daemon details are returned.

### Streams and `docker exec`

Everything `docker-policy` doesn't inspect is forwarded unchanged and streamed both ways (`docker logs -f`, pull progress). `docker exec` and `docker attach` upgrade the HTTP connection; `docker-policy` forwards the request, and only once `docker-proxy` answers `101 Switching Protocols` does it tunnel the raw stream. Until then nothing else the client sends on that connection is forwarded, and requests `docker-policy` inspects are never upgraded.

### What `docker-proxy` checks

`docker-proxy` matches the method and the request **path** only, never the query string or (apart from bind mounts) the body. Its rules are the second, independent layer:

- **Container list.** A label or name filter for `GET /containers/json` travels in the query string, so the proxy can't require one. The endpoint is not allowed at all instead, and the driver keeps its own record of the sandboxes it created (above). The cost: sandboxes created before that record existed, or whose record was deleted by hand, are not swept; they stop when their keep-alive runs out (`RUNNER_SANDBOX_MAX_LIFETIME`) and `--rm` removes them.
- **Images.** Pulls are allowed; image build, push, load and tag are not.

Attach, wait and logs are allowed by sandbox name for diagnosing a sandbox (`docker attach <name>`, `docker wait <name>`, or the API's `logs` endpoint). The docker CLI's `docker logs` and `docker start -a` look the container up and then address it by id, which the rules refuse like any other id.

Per-container rules also allow `/exec/<64 hex>` for `docker exec`. An exec id is not a container id: the daemon generates it when `POST /containers/<sandbox name>/exec` creates the exec instance, so it only ever refers to a command in a sandbox.

### One set of settings

The runner and `docker-policy` read the same variables (`RUNNER_WORKSPACE_ROOT`, `RUNNER_CACHE_ROOT`, `RUNNER_DEFAULT_IMAGE`, `RUNNER_SANDBOX_IMAGE_REGISTRIES`, `RUNNER_OCI_RUNTIME`, `RUNNER_EGRESS_NETWORK`, `RUNNER_SANDBOX_MAX_CPU`, `RUNNER_SANDBOX_MAX_MEMORY`, `RUNNER_SANDBOX_MAX_PIDS`) with the same defaults and parsers (`packages/sandbox-driver/src/sandbox-settings.ts`). `docker-compose.prod.yml` passes them to both services from one anchor (`x-env-sandbox-policy`), and the sandbox uid:gid from another (`x-runner-user`, also the runner's `user:`). Change them in `.env` and restart both services.

### Tests

- `apps/docker-policy-proxy/test/policy.test.ts`: every refused field, query parameter and image, and the create bodies the docker CLI sends for the driver (captured from the CLI in the runner image and a current one).
- `apps/docker-policy-proxy/test/proxy.test.ts`: forwarding, streaming, refusals, size limits, canonical paths, keep-alive connections, upgrades and the client allowlist.
- `packages/sandbox-driver/test/docker-proxy-policy.spec.ts`: `docker-proxy`'s allowlist evaluated the way the proxy does, and the wiring in `docker-compose.prod.yml` (networks, clients, uids, shared settings).

Further daemon-side controls combine with this setup:

- a daemon-side authorization plugin, for hosts that run other workloads too (it gates every client of the daemon, not only the runner);
- rootless Docker (Mitigation 2 below);
- gVisor for the sandboxes (Mitigation 3 below);
- a separate sandbox host.

### Devcontainer builds

`MERGECREW_ENABLE_DEVCONTAINER_BUILD=1` needs `docker build`, which `docker-proxy` refuses. Leave it unset with this compose file, or add the build endpoints deliberately on a dedicated single-tenant host.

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

It adds a second boundary between a sandbox and the host kernel. Combine it with the proxies and Mitigation 2 for defense in depth.

## Recommendations by deployment shape

| Deployment                                            | Recommended hardening                                                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Any `docker-compose.prod.yml` deploy                  | The shipped Docker API proxies plus the driver checks (default).                                |
| Multi-tenant signups, or code you don't fully trust   | + Mitigation 3 (gVisor on sandboxes), and keep the host kernel patched.                         |
| Multi-operator, or a host shared with other workloads | + Mitigation 2 (rootless docker), or a daemon authorization plugin that covers every client.    |
| Regulated (PCI / HIPAA / FedRAMP-adjacent)            | Mitigation 2 (rootless docker) **as the default**, plus 3. Document in your compliance posture. |

## Verification

```sh
docker compose -f docker-compose.prod.yml ps docker-policy docker-proxy   # both (healthy)
docker exec mergecrew-runner sh -c 'echo $DOCKER_HOST'
# → tcp://docker-policy:2375
docker exec mergecrew-runner docker version            # works through both proxies
docker exec mergecrew-runner docker ps 2>&1 | tail -1   # refused (403): no container list
docker exec mergecrew-runner docker volume ls 2>&1      # refused (403)
docker exec mergecrew-runner docker inspect mergecrew-api 2>&1 | tail -1   # refused (403)
docker exec mergecrew-runner docker start mergecrew-api 2>&1 | tail -1     # refused (403)

# docker-policy: a sandbox-named create with a setting outside the policy
docker exec mergecrew-runner sh -c 'docker create --name "mergecrew-$(cat /proc/sys/kernel/random/uuid)-0123abcd" --privileged alpine:3.20 true' 2>&1 | tail -1
# → Error response from daemon: sandbox policy: User: must be "10003:10003", got ""
docker exec mergecrew-runner docker pull quay.io/evil/x:1 2>&1 | tail -1
# → Error response from daemon: sandbox policy: fromImage: image "quay.io/evil/x:1" is not from an allowed registry ...
docker logs mergecrew-docker-policy 2>&1 | grep -c docker_policy.refused   # one line per refusal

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
- [ADR-0011](../adrs/0011-docker-api-proxy.md) — why a path proxy.
- [ADR-0012](../adrs/0012-docker-policy-proxy.md) — why a policy proxy, compared with an authorization plugin and rootless Docker.
- [`23-runner-network-policy.md`](23-runner-network-policy.md) — per-project egress allowlist (orthogonal to socket exposure; combines well with the proxy mitigation).
