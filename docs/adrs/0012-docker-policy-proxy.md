# ADR-0012: Sandbox create requests checked by a policy proxy

**Status:** Accepted — 2026-12-04.

## Context

[ADR-0011](0011-docker-api-proxy.md) puts a path-filtering Docker API proxy (`docker-proxy`, wollomatic/socket-proxy) between the runner and the daemon. It decides by HTTP method and path. Two things a sandbox needs are decided elsewhere:

- **Container settings.** `POST /containers/create` carries every setting in its JSON body: user, privileged mode, capabilities, devices, namespaces, security options, mounts, runtime, cgroup parent, sysctls and resource limits. The path proxy checks bind-mount sources and nothing else in the body.
- **Image registry.** `POST /images/create` names the image in its query string, which the path proxy doesn't read.

The sandbox driver (`packages/sandbox-driver/src/run-args-policy.ts`) checks both before it calls the API. We want the same rules enforced outside the runner process too, by a component the runner can't configure or bypass, so that the policy holds whatever the runner sends.

Constraints: one VM, stock Docker, `docker compose`; the operator's own `docker` commands and deploys keep working unchanged; streaming calls and `docker exec` (an HTTP connection upgrade) keep working; the policy values are the operator's runner settings, not a second copy of them.

## Options

**A. A policy proxy of our own** in front of `docker-proxy`. A small HTTP service parses create bodies and pull queries, checks them against an allowlist and forwards everything else to the path proxy.

**B. A Docker authorization plugin** (for example OPA's `opa-docker-authz` with a Rego policy). The daemon calls the plugin for every API request, with the JSON body when it is small enough, and the plugin allows or denies it.

**C. Rootless Docker.** The daemon runs as an unprivileged user, so container root and every daemon action carry that user's privileges, not root's.

|                                      | A. Policy proxy                                            | B. Authz plugin                                                                 | C. Rootless Docker                                                                                            |
| ------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Checks create bodies and pull images | Yes                                                        | Yes (Rego policy we write)                                                      | No; it limits what any container can reach on the host instead                                                |
| Install                              | A compose service                                          | Plugin on the host, `authorization-plugins` in `daemon.json`, daemon restart    | Host setup: uidmap, cgroups v2 delegation, AppArmor user-namespace profile on Ubuntu 24.04                    |
| Scope                                | Only the runner's requests                                 | Every client of the daemon, including the operator and `docker compose` deploys | The whole daemon and every container on it                                                                    |
| If it stops                          | Runner sandboxes fail to start; the rest of the stack runs | Every Docker API call fails until it is back, deploys included                  | n/a                                                                                                           |
| Networking                           | Unchanged                                                  | Unchanged                                                                       | slirp4netns / pasta; the egress network and nftables rules (#573) and `host.docker.internal` work differently |
| Settings                             | The runner's own variables, same parser                    | A second copy in Rego                                                           | n/a                                                                                                           |
| Tested with                          | Unit tests next to the driver, and the real daemon         | The real daemon only                                                            | The real daemon only                                                                                          |

## Decision

We will run our own policy proxy (option A) as the runner's only route to Docker, keep the path proxy behind it as the only holder of the socket, and keep the driver checks.

1. **Two hops.** `runner → docker-policy → docker-proxy → /var/run/docker.sock`. `docker-policy` (`apps/docker-policy-proxy`) shares the internal `docker-api` network with the runner only, and the internal `docker-upstream` network with `docker-proxy` only. It accepts connections from the `runner` service's address; `docker-proxy` accepts them from `docker-policy`'s. It runs as uid 10005 with a read-only root, no capabilities, no volumes and a healthcheck.
2. **Container create.** The JSON body is parsed (at most 256 KiB) and checked field by field against an explicit allowlist: the user is the runner's own uid:gid; read-only root, `CapDrop: ALL` and `no-new-privileges` are required; privileged mode, added capabilities, devices, host or container namespaces, other security options, a non-default runtime, cgroup parent, sysctls, mounts, volumes-from, port bindings, log drivers and restart policies are refused; binds come from below `RUNNER_WORKSPACE_ROOT` or `RUNNER_CACHE_ROOT`; the network is `none` or `RUNNER_EGRESS_NETWORK`; cpu, memory and pids are set and within `RUNNER_SANDBOX_MAX_*`; `/dev/shm`, tmpfs sizes and `nofile` have ceilings; the image passes the registry rule below; the container name is a sandbox name. A field the policy doesn't know may appear only with a zero value. Keys must match exactly, because the daemon reads JSON keys case-insensitively. The validated object is what gets forwarded, with a canonical query string.
3. **Image pull.** Only `fromImage`, `tag` and `platform` are accepted, each once. The image must come from `RUNNER_SANDBOX_IMAGE_REGISTRIES` or be `RUNNER_DEFAULT_IMAGE`, resolved with the driver's own functions (`qualifyImageRef`, `imageAllowed`). Image ids are refused.
4. **`GET /info`.** The docker CLI asks for it before a pull, to find the default registry. `docker-policy` answers it itself with `IndexServerAddress` only; nothing about the host or daemon is returned and the request never reaches the daemon.
5. **Everything else** is forwarded unchanged to the path rules, streaming both ways. Connection upgrades (`docker exec`, `docker attach`) become a raw tunnel once the upstream answers `101`; until then nothing the client sends after the request is forwarded. Requests `docker-policy` inspects are never upgraded. Paths must be in canonical form (no percent-encoding, empty or dot segments), so the path it matches is the path the next hops see.
6. **Fail closed.** A body that is too large, compressed, not JSON or outside the policy, an unexpected query parameter, and any internal error are refused with a Docker-style JSON error.
7. **One source of truth.** The runner and `docker-policy` read the same variables through the same functions (`packages/sandbox-driver/src/sandbox-settings.ts`, exported as `@mergecrew/sandbox-driver/policy`). `docker-compose.prod.yml` passes them to both services from one YAML anchor, and the sandbox uid from another. A test checks that wiring.

## Consequences

**Good.**

- Every container the runner creates has the sandbox settings, and every image it pulls comes from an allowed registry, whatever the runner process sends.
- Nothing changes on the host: no daemon flags, plugins or restarts. The operator's own Docker use is untouched.
- The policy lives next to the driver, uses its functions and is unit-tested against create bodies captured from the docker CLI versions we ship.
- `docker pull` from the runner no longer logs a warning about `/info`.

**Bad.**

- A security-relevant service we own. It is kept small and plain: Node built-ins only, no third-party packages, about 1,200 lines of source with comments, half of it the field list.
- One more container (128 MB limit) and image to build and deploy.
- The allowlist follows the Docker API. A newer docker CLI that sends a new field with a non-zero value is refused until the policy learns the field; the error names it.

## Alternatives considered

- **Authorization plugin (B).** The same policy work, written in Rego instead of next to the driver, plus host-level installation, and it gates every client of the daemon. Its failure mode stops deploys. A good fit for hosts shared with other workloads; [Docker socket security](../03-infrastructure/37-runner-docker-sock-security.md) shows how to add one on top.
- **Rootless Docker (C).** Strong host protection, but it doesn't check what is asked for, and it changes networking and host setup for the whole stack. It combines with this design and stays documented as an option.
- **Replace `docker-proxy` with the policy proxy.** One container fewer, but the policy proxy would then hold the socket. Keeping the off-the-shelf path proxy as the only socket holder gives two independent layers, so a gap in one is covered by the other.
- **Rebuild the body from the parsed `docker create` flags in the driver.** That is the driver check we already have; it runs inside the runner.

## Realized in

- `apps/docker-policy-proxy`, `infra/docker/Dockerfile.docker-policy-proxy`, the `docker-policy` service and `docker-upstream` network in `docker-compose.prod.yml`.
- `packages/sandbox-driver/src/sandbox-settings.ts` (shared settings) and `packages/sandbox-driver/test/docker-proxy-policy.spec.ts` (wiring).
- [Docker socket security](../03-infrastructure/37-runner-docker-sock-security.md) describes the setup.
