# ADR-0011: Sandbox containers through a restricted Docker API proxy

**Status:** Accepted — 2026-12-04. Amended by [ADR-0012](0012-docker-policy-proxy.md): the runner now reaches this proxy through `docker-policy`, and this proxy accepts connections from `docker-policy` only.

## Context

The docker sandbox driver is the default for the built-in runner ([runner isolation](../02-architecture/13-runner-isolation.md)). The runner creates one container per step and runs build commands in it with `docker exec`. To do that it needs the Docker Engine API.

The Docker API has no fine-grained authorization. Any client that can reach the daemon's socket can create any container with any flags, so socket access is equivalent to root on the host. The runner is also the service closest to code the agents write and run. Mounting the socket into it would make the runner's privileges the host's privileges.

We need a design that:

- works on a single VM with a stock Docker install and `docker compose`;
- lets the runner do exactly what the driver needs (create, start, exec, inspect, stop and remove its own sandboxes, and pull images) and nothing else;
- doesn't add a custom service we would have to maintain.

## Decision

We will put a restricted Docker API proxy between the runner and the daemon, and keep the driver's own checks as a second layer.

1. **One holder of the socket.** A `docker-proxy` service runs [`wollomatic/socket-proxy`](https://github.com/wollomatic/socket-proxy), pinned by digest. It is the only container that mounts `/var/run/docker.sock`. It runs as `nobody` plus the socket's group (`DOCKER_GID`), with no capabilities and a read-only filesystem.
2. **Private network.** The runner sets `DOCKER_HOST=tcp://docker-proxy:2375`. The proxy and the runner share the `docker-api` network, which is `internal: true` and has no other members. The proxy also only accepts connections from the `runner` service.
3. **Allowlist on the server side.** The proxy allows only the method and path pairs the driver uses: ping and version, create, start, exec, inspect, kill, remove and image pull. Start, exec, inspect, kill and remove match only sandbox container names (`mergecrew-<run uuid>-<8 hex>`), so the other containers on the host are out of reach. There is no container list: the proxy can't require a filter (it doesn't see the query string), so the driver records the sandboxes it creates instead. Bind-mount sources must sit under `/var/mergecrew/work` or `/var/mergecrew/cache`. Builds, volumes, networks, swarm, plugins and system endpoints are refused.
4. **Driver checks on every request.** Before any API call, the driver (`packages/sandbox-driver/src/run-args-policy.ts`) allows only a fixed set of `docker run` flags. It requires a non-root numeric user, a read-only root, `--cap-drop ALL` and `no-new-privileges`. It refuses privileged mode, added capabilities, devices and host namespaces, and it checks the network, the image registry and the resource ceilings.
5. **Hardened services.** Every service in `docker-compose.prod.yml` drops all capabilities, sets `no-new-privileges`, runs with a read-only root and uses its own uid. A one-shot `prepare-volumes` service gives the data directories to those uids.

## Consequences

**Good.**

- The runner never holds the socket. The Docker calls it can make are the ones the driver needs, on the containers the driver creates.
- No new code to maintain on the proxy side; the policy is a handful of command-line flags in the compose file.
- Operators can add daemon-side controls (an authorization plugin, rootless Docker, gVisor) without changing the runner.

**Bad.**

- One more service and two new settings: `DOCKER_GID` is required, and `RUNNER_SANDBOX_UID`, `RUNNER_SANDBOX_GID` and `RUNNER_DOCKER_GID` are gone. Existing installs re-own their data directories once on upgrade (`prepare-volumes` does it).
- Devcontainer builds need `docker build`, which the proxy refuses. They stay off with this compose file.
- The proxy filters by method, path and bind mounts. The other container-create fields and the image of a pull are checked by the driver, and, since [ADR-0012](0012-docker-policy-proxy.md), by a policy proxy in front of this one.

## Alternatives considered

- **Mount the socket into the runner.** Simplest, and what many CI systems do. Rejected because it gives the runner host root.
- **Rootless Docker as the default.** Strong, but it needs cgroups v2, user-namespace setup and slirp networking on every host. Documented as an option, not a requirement.
- **A custom proxy that parses container-create bodies.** Could enforce every field server side, but it is a security-critical service we would own. The pinned off-the-shelf proxy plus the driver checks covers the same rules with less code.
- **A sandbox-per-VM driver (Firecracker, Kata).** Stronger isolation, much heavier to run. See [the microVM decision](../02-architecture/14-runner-microvm-decision.md).

## Realized in

- #1025: docker is the default sandbox driver; process mode is for local development.
- #1029: the `docker-proxy` service, the `docker-api` network, service uids and container hardening.
- #1036: sandbox lifecycle, operator ceilings and the image registry allowlist.
- [Docker socket security](../03-infrastructure/37-runner-docker-sock-security.md) and [VM deploy § 5](../03-infrastructure/19-vm-deploy.md#5-docker-api-proxy-and-service-uids) describe the setup.
