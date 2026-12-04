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

# docker-compose.prod.yml has no default image tag. Use MERGECREW_TAG
# from the environment or .env; otherwise tag this build with the
# checked-out commit.
if [ -z "${MERGECREW_TAG:-}" ] && ! grep -qE '^MERGECREW_TAG=[^[:space:]]' .env; then
  MERGECREW_TAG="$(git rev-parse --short=12 HEAD)"
  export MERGECREW_TAG
  echo "==> MERGECREW_TAG not set; tagging this build $MERGECREW_TAG."
  echo "    Add MERGECREW_TAG=$MERGECREW_TAG to .env so manual docker compose commands find it."
fi

# Database role split (app / system / migrator) must be configured
# before anything is built or started. See infra/sql/README.md.
./scripts/check-prod-env.sh

echo "==> Building images"
$COMPOSE build

echo "==> Running prisma migrations"
$COMPOSE --profile migrate run --rm migrate

echo "==> Starting services"
$COMPOSE up -d --wait --wait-timeout "${DEPLOY_WAIT_TIMEOUT:-180}"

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
