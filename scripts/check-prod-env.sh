#!/usr/bin/env bash
# Preflight for docker-compose.prod.yml: checks the database role
# split before a deploy touches anything. Called by deploy.sh; safe to
# run by hand.
#
#   DATABASE_URL          mergecrew_app       (runtime, RLS enforced)
#   DATABASE_SYSTEM_URL   mergecrew_system    (runtime, cross-tenant, DML only)
#   DATABASE_MIGRATE_URL  mergecrew_migrator  (migrate service only)
#
# Also requires SKILL_SIGNING_KEY (runner skill policy HMAC key),
# REDIS_PASSWORD with a matching REDIS_URL, and the docker sandbox
# driver: RUNNER_SANDBOX unset or docker. kubernetes and fargate aren't
# supported yet. RUNNER_SANDBOX=process is for local development and is
# refused unless MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1.
# MERGECREW_DEV_AUTO_LOGIN must be off.
# DOCKER_GID must match the group of /var/run/docker.sock (docker-proxy).
# MERGECREW_STEP_CREDENTIAL_KEY signs the runner's per-step credentials.
# RUNNER_EGRESS_PROXY_SECRET, when set, must be 32+ characters.
#
# See infra/sql/README.md and docs/self-hosting.md#deploy-on-a-single-host.

set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "ERROR: .env not found." >&2
  exit 1
fi

# Read KEY from the shell (compose gives it precedence) or else .env,
# without sourcing .env (values may hold `$`, spaces, multi-line PEMs).
env_value() {
  local key="$1"
  if [ -n "${!key:-}" ]; then
    printf '%s' "${!key}"
    return
  fi
  sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 |
    sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# postgresql://user:pass@host/db -> user
url_user() {
  printf '%s' "$1" | sed -n 's#^[a-z]*://\([^:@/]*\).*#\1#p'
}

fail=0
err() {
  echo "ERROR: $*" >&2
  fail=1
}

app_url="$(env_value DATABASE_URL)"
system_url="$(env_value DATABASE_SYSTEM_URL)"
migrate_url="$(env_value DATABASE_MIGRATE_URL)"

[ -n "$app_url" ] || err "DATABASE_URL is not set (mergecrew_app role)."
[ -n "$system_url" ] || err "DATABASE_SYSTEM_URL is not set (mergecrew_system role). Services fail closed without it in production; create the role with infra/sql/native-bootstrap.sql."
[ -n "$migrate_url" ] || err "DATABASE_MIGRATE_URL is not set (mergecrew_migrator role); the migrate service needs it."

# The runner's skill policy engine refuses high-impact skills (commit,
# PR, deploy) in production without its HMAC key.
skill_key="$(env_value SKILL_SIGNING_KEY)"
if [ -z "$skill_key" ]; then
  err "SKILL_SIGNING_KEY is not set (runner skill policy HMAC key, 32+ bytes). Generate one with: openssl rand -hex 32"
elif [ "${#skill_key}" -lt 32 ]; then
  err "SKILL_SIGNING_KEY is shorter than 32 characters. Generate one with: openssl rand -hex 32"
fi

# Redis requires a password; every service connects with it in
# REDIS_URL (redis://:<password>@redis:6379).
redis_password="$(env_value REDIS_PASSWORD)"
redis_url="$(env_value REDIS_URL)"
if [ -z "$redis_password" ]; then
  err "REDIS_PASSWORD is not set. Generate one with: openssl rand -hex 32, then set REDIS_URL=redis://:<password>@redis:6379"
elif [ "${#redis_password}" -lt 32 ]; then
  err "REDIS_PASSWORD is shorter than 32 characters. Generate one with: openssl rand -hex 32"
elif ! printf '%s' "$redis_password" | grep -Eq '^[A-Za-z0-9._~-]+$'; then
  err "REDIS_PASSWORD must be URL-safe (letters, digits, . _ ~ -) so it can go in REDIS_URL as is. Use: openssl rand -hex 32"
else
  case "$redis_url" in
    *":${redis_password}@"*) ;;
    *) err "REDIS_URL does not carry REDIS_PASSWORD. Set REDIS_URL=redis://:<REDIS_PASSWORD>@redis:6379" ;;
  esac
fi

# Step credentials: the runner holds no KMS master key or GitHub App
# key; the orchestrator signs a per-step credential with this key and the
# api verifies it before handing out that step's secrets.
step_key="$(env_value MERGECREW_STEP_CREDENTIAL_KEY)"
if [ -z "$step_key" ]; then
  err "MERGECREW_STEP_CREDENTIAL_KEY is not set (signs the runner's per-step credentials, 32+ bytes). Generate one with: openssl rand -hex 32"
elif [ "${#step_key}" -lt 32 ]; then
  err "MERGECREW_STEP_CREDENTIAL_KEY is shorter than 32 characters. Generate one with: openssl rand -hex 32"
elif [ "$step_key" = "$skill_key" ]; then
  err "MERGECREW_STEP_CREDENTIAL_KEY must differ from SKILL_SIGNING_KEY (the runner holds the skill key)."
fi

# Sandbox driver. Unset means docker. The process driver runs build
# steps inside the runner container with no isolation; the runner itself
# refuses it in production, and failing here keeps the running stack
# untouched. The runner refuses kubernetes and fargate too, for now.
sandbox_mode="$(env_value RUNNER_SANDBOX | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
unsandboxed_opt_in="$(env_value MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER)"
case "${sandbox_mode:-docker}" in
  docker) ;;
  kubernetes | k8s | fargate)
    err "RUNNER_SANDBOX=$sandbox_mode is not supported yet: the sandbox doesn't receive the repository checkout. Use docker (unset RUNNER_SANDBOX)."
    ;;
  process)
    if [ "$unsandboxed_opt_in" = "1" ]; then
      echo "WARNING: RUNNER_SANDBOX=process with MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1: build steps run unsandboxed inside the runner container." >&2
    else
      err "RUNNER_SANDBOX=process is for local development only. Unset it (the default is docker). To run unsandboxed in production anyway, set MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER=1."
    fi
    ;;
  *) err "RUNNER_SANDBOX must be unset or docker; got '$sandbox_mode'." ;;
esac

# Sandbox egress proxy (optional): one secret shared by the runner and
# runner-egress-proxy. Unset leaves sandboxes with no network.
egress_key="$(env_value RUNNER_EGRESS_PROXY_SECRET)"
if [ -z "$egress_key" ]; then
  echo "NOTE: RUNNER_EGRESS_PROXY_SECRET is not set: build sandboxes have no network, so installs and tests that download packages fail. See docs/runners.md#network-egress." >&2
elif [ "${#egress_key}" -lt 32 ]; then
  err "RUNNER_EGRESS_PROXY_SECRET is shorter than 32 characters. Generate one with: openssl rand -hex 32"
elif [ "$egress_key" = "$skill_key" ] || [ "$egress_key" = "$step_key" ]; then
  err "RUNNER_EGRESS_PROXY_SECRET must differ from SKILL_SIGNING_KEY and MERGECREW_STEP_CREDENTIAL_KEY."
fi
if [ -n "$(env_value RUNNER_EGRESS_NETWORK)" ]; then
  echo "WARNING: RUNNER_EGRESS_NETWORK is deprecated; set RUNNER_EGRESS_PROXY_SECRET instead (docs/runners.md#network-egress)." >&2
fi

# Slim runner image (no build toolchain): only valid with a container
# sandbox driver (above).
image_variant="$(env_value RUNNER_IMAGE_VARIANT)"
case "$image_variant" in
  '') ;;
  slim)
    if [ "${sandbox_mode:-docker}" = "process" ]; then
      err "RUNNER_IMAGE_VARIANT=slim has no build toolchain and needs a container sandbox driver; unset RUNNER_SANDBOX (docker) or unset RUNNER_IMAGE_VARIANT."
    fi
    ;;
  *) err "RUNNER_IMAGE_VARIANT must be empty or 'slim', got '$image_variant'." ;;
esac

# Dev auto-login signs every web visitor in as the dev user. The API and
# web refuse to boot with it in production; fail here first so the
# running stack is left as is.
if [ "$(env_value MERGECREW_DEV_AUTO_LOGIN)" = "true" ]; then
  err "MERGECREW_DEV_AUTO_LOGIN=true signs every visitor in as the dev user. Set MERGECREW_DEV_AUTO_LOGIN=false (or remove it)."
fi
if [ "$(env_value MERGECREW_DEMO_MODE)" = "1" ]; then
  echo "WARNING: MERGECREW_DEMO_MODE=1: runs return canned output and the demo project accepts writes. Set it to 0 unless this is a demo instance." >&2
fi

# The runner reaches Docker only through the docker-proxy service, which
# runs as nobody plus the socket's group.
docker_gid="$(env_value DOCKER_GID)"
sock_gid=""
if [ -S /var/run/docker.sock ]; then
  sock_gid="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock 2>/dev/null || true)"
fi
if [ -z "$docker_gid" ]; then
  err "DOCKER_GID is not set. The docker-proxy service needs the group id of /var/run/docker.sock: echo \"DOCKER_GID=${sock_gid:-\$(stat -c %g /var/run/docker.sock)}\" >> .env"
elif ! printf '%s' "$docker_gid" | grep -Eq '^[0-9]+$'; then
  err "DOCKER_GID must be a numeric group id, got '$docker_gid'."
elif [ -n "$sock_gid" ] && [ "$sock_gid" != "$docker_gid" ]; then
  err "DOCKER_GID=$docker_gid but /var/run/docker.sock belongs to group $sock_gid. Set DOCKER_GID=$sock_gid in .env."
fi

if [ -n "$system_url" ] && [ -n "$migrate_url" ]; then
  if [ "$system_url" = "$migrate_url" ] || [ "$(url_user "$system_url")" = "$(url_user "$migrate_url")" ]; then
    err "DATABASE_SYSTEM_URL uses the migrator role. Point it at mergecrew_system."
  fi
fi
if [ -n "$app_url" ] && [ -n "$migrate_url" ] && [ "$(url_user "$app_url")" = "$(url_user "$migrate_url")" ]; then
  err "DATABASE_URL uses the migrator role. Point it at mergecrew_app."
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi

docker compose -f docker-compose.prod.yml config --quiet
echo "==> Preflight OK (app=$(url_user "$app_url"), system=$(url_user "$system_url"), migrate=$(url_user "$migrate_url"), sandbox=${sandbox_mode:-docker})"
