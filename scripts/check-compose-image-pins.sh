#!/usr/bin/env bash
# Fails when a third-party image in a compose file is unpinned: no tag,
# or a moving `latest` / `stable` / `edge` / `dev` tag (#893). First-party
# images (mergecrew/*, ghcr.io/mergecrew/*) are built from this repo and
# tagged by the deploy, so they are skipped.
#
# Usage: scripts/check-compose-image-pins.sh [compose files...]
set -euo pipefail

cd "$(dirname "$0")/.."

files=("$@")
if [ "${#files[@]}" -eq 0 ]; then
  files=(docker-compose*.yml)
fi

fail=0
for f in "${files[@]}"; do
  while IFS= read -r line; do
    lineno="${line%%:*}"
    ref="$(printf '%s' "${line#*:}" | sed -E "s/^[[:space:]]*#?[[:space:]]*image:[[:space:]]*//; s/[[:space:]]+#.*$//; s/^['\"]//; s/['\"]$//")"
    case "$ref" in
      mergecrew/* | ghcr.io/mergecrew/*) continue ;;
    esac
    name="${ref%@*}"
    tag=""
    # The tag is whatever follows the last ':' after the last '/'
    # (a ':' before that is a registry port).
    last="${name##*/}"
    case "$last" in *:*) tag="${last##*:}" ;; esac
    case "$tag" in
      '' | latest | stable | edge | dev | main | master)
        echo "ERROR: $f:$lineno: third-party image '$ref' is not pinned to a release tag or digest." >&2
        fail=1
        ;;
    esac
  done < <(grep -nE '^[[:space:]]*image:' "$f" || true)
done

if [ "$fail" -ne 0 ]; then
  echo "Pin third-party images to a release tag (ideally tag@sha256:digest)." >&2
  exit 1
fi
echo "compose image pins: OK (${files[*]})"
