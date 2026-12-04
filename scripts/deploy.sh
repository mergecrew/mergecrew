#!/usr/bin/env bash
# Deploy Mergecrew on a single VM. Idempotent — re-run after every `git pull`.
# Containers bind to 127.0.0.1 only; the host's reverse proxy (Caddy / nginx)
# fronts them. Postgres is on the host, reached via host.docker.internal.

set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "ERROR: .env not found. Copy .env.example and fill it in." >&2
  exit 1
fi

COMPOSE="docker compose -f docker-compose.prod.yml"

# shellcheck source=lib/deploy-disk.sh
. ./scripts/lib/deploy-disk.sh
# Building needs room for the new images next to the running ones plus
# the BuildKit cache, so the default is higher than deploy-pull.sh's.
MIN_FREE_GB="${DEPLOY_MIN_FREE_GB:-10}"
BUILD_CACHE_MAX="${DEPLOY_BUILD_CACHE_MAX:-5gb}"

# Database role split (app / system / migrator) must be configured
# before anything is built or started. See infra/sql/README.md.
./scripts/check-prod-env.sh

# Trim the build cache and drop dangling images left by earlier builds,
# then refuse to start a build that would run out of space half way.
prune_build_cache "$BUILD_CACHE_MAX"
docker image prune -f >/dev/null || true
require_free_disk "$MIN_FREE_GB" "before building images"

echo "==> Building images"
# --profile migrate also builds the migrate one-shot's image (the api
# Dockerfile's `migrate` target).
$COMPOSE --profile migrate build
# Keep the cache from growing deploy over deploy.
prune_build_cache "$BUILD_CACHE_MAX"

echo "==> Running prisma migrations"
$COMPOSE --profile migrate run --rm migrate

echo "==> Starting services"
$COMPOSE up -d --wait --wait-timeout "${DEPLOY_WAIT_TIMEOUT:-180}"

# The images the old containers used are dangling now.
docker image prune -f >/dev/null || true

$COMPOSE ps
echo
$COMPOSE logs --tail=20 api web orchestrator runner worker-cron

cat <<'EOF'

✓ Up.
  - web → 127.0.0.1:3000
  - api → 127.0.0.1:4000
Configure the host reverse proxy to forward your domain to those ports.

Commands:
  docker compose -f docker-compose.prod.yml logs -f
  docker compose -f docker-compose.prod.yml down
  docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate   # one-off migrations
EOF
