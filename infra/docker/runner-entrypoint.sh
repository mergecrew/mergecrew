#!/bin/sh
# Runner supervisor entrypoint (EPIC #828).
#
# 1. Docker socket group. docker-compose.prod.yml runs the runner as a
#    non-root uid that reaches Docker through a restricted API proxy
#    (DOCKER_HOST), so this step is skipped there. Other setups that
#    bind-mount /var/run/docker.sock and start the container as root
#    get the old behaviour: the socket is owned root:docker with a
#    host-specific GID, so this script ensures a group with that GID
#    exists, adds `node` to it, and drops to `node` with gosu. Override
#    the GID with RUNNER_DOCKER_GID.
#
#    Never in process mode: RUNNER_SANDBOX=process runs build steps in
#    this container, and they must not reach the Docker daemon.
#
# 2. Environment handoff. Any process running as the runner's uid can
#    read the runner's initial environment from /proc/<pid>/environ, so
#    the runner is started with only a few non-secret variables and
#    receives the rest through a private file named by
#    MERGECREW_ENV_FILE, which apps/runner/src/boot-env.ts loads and
#    deletes before anything else runs. Set MERGECREW_ENV_HANDOFF=0 to
#    skip it (debugging only).
set -e

mode=$(printf '%s' "${RUNNER_SANDBOX:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
[ -n "$mode" ] || mode=docker

run_as=""
if [ "$(id -u)" = "0" ]; then
  run_as=node
  if [ -S /var/run/docker.sock ]; then
    if [ "$mode" = "process" ]; then
      echo "runner-entrypoint: RUNNER_SANDBOX=process; not giving the runner access to the mounted Docker socket" >&2
    else
      SOCK_GID="${RUNNER_DOCKER_GID:-$(stat -c '%g' /var/run/docker.sock)}"
      if ! getent group "$SOCK_GID" >/dev/null 2>&1; then
        addgroup --gid "$SOCK_GID" --system docker-host >/dev/null
      fi
      GROUP_NAME=$(getent group "$SOCK_GID" | cut -d: -f1)
      adduser node "$GROUP_NAME" >/dev/null 2>&1 || true
    fi
  fi
fi

if [ -n "$run_as" ]; then
  set -- gosu "$run_as" "$@"
fi

if [ "${MERGECREW_ENV_HANDOFF:-1}" != "0" ]; then
  umask 077
  envdir=$(mktemp -d "${TMPDIR:-/tmp}/mergecrew-env.XXXXXX")
  envfile="$envdir/env.json"
  node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env), { mode: 0o600 })' "$envfile"
  if [ -n "$run_as" ]; then
    chown -R "$run_as" "$envdir"
  fi
  set -- "MERGECREW_ENV_FILE=$envfile" "$@"
  # Non-secret variables the node binary or the runtime need before
  # boot-env.ts runs. Everything else arrives through the file.
  for key in PATH HOME HOSTNAME LANG LC_ALL TZ TMPDIR NODE_ENV NODE_OPTIONS \
    NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR NODE_VERSION YARN_VERSION; do
    eval "isset=\${$key+x}"
    if [ -n "$isset" ]; then
      eval "value=\$$key"
      set -- "$key=$value" "$@"
    fi
  done
  set -- env -i "$@"
fi

exec "$@"
