# Docker socket security for the supervisor

The docker sandbox driver (the default) needs the Docker API: the supervisor (`apps/runner`) creates one container per step and runs build commands in it with `docker exec`. Raw access to that API is root on the host, so [`docker-compose.prod.yml`](../../docker-compose.prod.yml) never mounts `/var/run/docker.sock` into the runner. The runner talks to a restricted API proxy instead. This page describes what that proxy enforces, what the driver enforces on top, and further options.

## What mounting `/var/run/docker.sock` actually grants

The Docker daemon's HTTP API has **no granular authentication**. Any process that can talk to the socket can:

- Create and run containers with arbitrary flags — including `--privileged`, `--pid=host`, `--ipc=host`, `--cap-add=SYS_ADMIN`.
- Bind-mount any host path into a new container (`-v /:/host`).
- Pull arbitrary images from any registry the daemon can reach.
- `exec` into any running container.

So an attacker with socket access has a one-line escalation to host root:

```sh
docker -H unix:///var/run/docker.sock run -d --rm \
  --privileged --pid=host -v /:/host \
  alpine chroot /host sh -c '… arbitrary host-root commands …'
```

**Mounting `/var/run/docker.sock` into a container is functionally equivalent to giving that container root access on the host.** No CVE required; the daemon works as designed.

## What ships: a restricted Docker API proxy

The `docker-proxy` service runs [`wollomatic/socket-proxy`](https://github.com/wollomatic/socket-proxy), pinned by digest. It is the only container that mounts the socket. The runner sets `DOCKER_HOST=tcp://docker-proxy:2375` and reaches it over the `docker-api` network. That network is `internal: true`, and only the runner and the proxy join it. The proxy also accepts connections from the `runner` service only (`-allowfrom=runner`). It runs as `nobody` plus the socket's group (`DOCKER_GID`), with no capabilities and a read-only filesystem.

The driver addresses every sandbox by name, `mergecrew-<run uuid>-<8 hex>`, never by container id. That lets the proxy tell sandboxes apart from the stack's own containers.

### Which layer enforces what

| Rule                                                                                                                       | Docker API proxy (server side)                                       | Sandbox driver (`run-args-policy.ts`, before any API call)            |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Only the API calls the driver needs: ping/version, list containers, create, start, exec, inspect, kill, remove, image pull | **yes** (method + path allowlist; everything else returns 403 / 405) | n/a                                                                   |
| Exec, inspect, kill and remove only on sandbox containers (by name), not on the api / runner / redis containers            | **yes**                                                              | yes (it only knows sandbox names)                                     |
| No image builds, volumes, networks, swarm, plugins, system endpoints                                                       | **yes**                                                              | n/a                                                                   |
| Bind-mount sources only under `/var/mergecrew/work` or `/var/mergecrew/cache`                                              | **yes** (`-allowbindmountfrom`; also refuses `VolumesFrom`)          | yes (step workspace, cache root, workspace root; normalised, no `..`) |
| No `--privileged`, no added capabilities, no devices, no host pid / ipc / uts / userns, no `--mount`                       | no (the proxy doesn't read those fields)                             | **yes** (flag allowlist)                                              |
| Network is `none` or the operator's egress network, never `host` / `container:`                                            | no                                                                   | **yes**                                                               |
| Non-root numeric `--user`, `--read-only`, `--cap-drop ALL`, `no-new-privileges` present                                    | no                                                                   | **yes**                                                               |
| Image reference is a plain image reference (no leading `-`, no spaces)                                                     | no                                                                   | **yes**                                                               |
| Images only from allowed registries (`RUNNER_SANDBOX_IMAGE_REGISTRIES`)                                                    | no                                                                   | **yes**                                                               |
| Resource ceilings (pids, per-command timeout, container lifetime, workspace size, free disk)                               | no                                                                   | **yes** (`RUNNER_SANDBOX_MAX_*`, `RUNNER_WORK_MIN_FREE_DISK`)         |

The proxy does not read the privileged, capability, device or namespace fields of a container create; the driver checks those on every request it makes. For limits on those fields that the daemon itself enforces, regardless of the client, add one of:

- a daemon-side authorization plugin, for example an OPA `authz` policy that rejects `Privileged`, `CapAdd`, `Devices`, host namespaces and other binds;
- rootless Docker (Mitigation 2 below);
- a separate sandbox host.

### Devcontainer builds

`MERGECREW_ENABLE_DEVCONTAINER_BUILD=1` needs `docker build`, which the proxy refuses. Leave it unset with this compose file, or add the build endpoints deliberately on a dedicated single-tenant host.

## Mitigation 2 — rootless docker (strongest)

[Docker rootless mode](https://docs.docker.com/engine/security/rootless/) runs the daemon as an unprivileged user (the one that owns the deploy), not root. Socket-RCE then only grants attacker-equivalent privileges to that user — not host root.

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

This doesn't address the supervisor compromise directly — it makes lateral movement from a _compromised sandbox_ into host kernel space much harder. Combine it with the proxy and Mitigation 2 for defense in depth.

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
docker exec mergecrew-runner docker ps                 # works through the proxy
docker exec mergecrew-runner docker volume ls 2>&1     # refused (403)
docker exec mergecrew-runner docker inspect mergecrew-api 2>&1 | tail -1   # refused (403)
docker exec mergecrew-runner docker run --rm -v /:/h alpine true 2>&1 | tail -1   # refused: bind mount restriction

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
- [`13-runner-isolation.md`](../02-architecture/13-runner-isolation.md) — overall isolation analysis.
- [`23-runner-network-policy.md`](23-runner-network-policy.md) — per-project egress allowlist (orthogonal to socket exposure; combines well with the proxy mitigation).
