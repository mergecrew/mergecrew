# shellcheck shell=bash
# Disk guards for scripts/deploy.sh and scripts/deploy-pull.sh (#929).
# Source this file; it only defines functions.
#
#   DEPLOY_MIN_FREE_GB       abort when Docker's data directory has less
#                            free space than this (GB). Each script sets
#                            its own default; 0 disables the check.
#   DEPLOY_BUILD_CACHE_MAX   cap on the BuildKit cache kept between
#                            builds (docker size string, default 5gb).

# Free space, in whole GB, on the filesystem that holds Docker's data
# directory (falls back to / when the daemon doesn't report it).
docker_free_gb() {
  local root
  root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  [ -n "$root" ] && [ -e "$root" ] || root=/
  df -Pk "$root" | awk 'NR==2 { printf "%d", $4 / 1024 / 1024 }'
}

# require_free_disk <min_gb> <what is about to happen>
# Exits 1 with a clear message when free space is below <min_gb>.
require_free_disk() {
  local min="$1" what="$2" free
  [ "$min" -gt 0 ] 2>/dev/null || return 0
  free="$(docker_free_gb)"
  if [ -z "$free" ]; then
    echo "WARN: could not read free disk space; skipping the low-disk check." >&2
    return 0
  fi
  if [ "$free" -lt "$min" ]; then
    cat >&2 <<MSG
ERROR: only ${free} GB free for Docker, below the ${min} GB minimum ${what}.
The running stack was left untouched. Free up space and re-run, e.g.:
  docker image prune -a      # images no container uses
  docker builder prune -a    # BuildKit cache
  docker system df           # what is using the space
Set DEPLOY_MIN_FREE_GB to change the threshold (0 disables the check).
MSG
    exit 1
  fi
  echo "==> Disk: ${free} GB free for Docker (minimum ${min} GB ${what})"
}

# prune_build_cache <max size, e.g. 5gb>
# Trims the BuildKit cache down to <max>, oldest entries first.
prune_build_cache() {
  local max="$1"
  echo "==> Capping BuildKit cache at ${max}"
  # --max-used-space is the current flag; older Docker releases only
  # have --keep-storage, which means the same for this purpose.
  docker builder prune -f --max-used-space "$max" >/dev/null 2>&1 ||
    docker builder prune -f --keep-storage "$max" >/dev/null 2>&1 ||
    echo "WARN: could not prune the build cache" >&2
}
