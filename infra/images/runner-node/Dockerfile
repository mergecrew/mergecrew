# Per-run workspace image for the docker SandboxDriver (#557).
# Distinct from infra/docker/Dockerfile.runner, which builds the
# supervisor process. This image is what the supervisor LAUNCHES
# per run; agent shell commands execute inside it.
#
# Contract — see docs/runners.md#runner-workspace-images:
#   - non-root user `mergecrew` uid/gid 1001
#   - `/workspace` exists, owned by 1001, mode 0775
#   - bash + git + ca-certificates + tini present
#   - mise installed; honors `.tool-versions` (#568)
#   - no secrets baked in, no SSH keys
#
# Size budget: ≤ 250 MB compressed (#558).

ARG NODE_TAG=26-bookworm-slim
FROM node:${NODE_TAG}

ARG MISE_VERSION=v2026.11.14
ARG MISE_SHA256_AMD64=6fa596291e9758106f761fea4f8e7fac6c3e7ff4714d5c0b9a76e16068db14f6
ARG MISE_SHA256_ARM64=7bd3b2d5ffff077a7662ba186c09600e5b40c1eee9df0c264ed67642ce0a8698

# Tooling. `curl` is needed for the mise install and is generally useful
# for build skills; `git` is required by repo.git.* skills; `tini` reaps
# zombies so the sleep-loop entrypoint behaves correctly under
# `docker exec`.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        tini \
    && rm -rf /var/lib/apt/lists/*

# Node 25+ images ship neither corepack nor yarn. Install corepack, then
# pnpm and yarn classic as plain global CLIs: the sandbox's root
# filesystem is read-only at run time, so `corepack enable` can't add
# shims there later. Same pins as runner-polyglot.
ARG COREPACK_VERSION=0.36.0
ARG PNPM_VERSION=11.29.0
ARG YARN_VERSION=1.22.22
RUN npm install -g --no-fund --no-audit "corepack@${COREPACK_VERSION}" \
    && rm -f /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && npm install -g --no-fund --no-audit "pnpm@${PNPM_VERSION}" "yarn@${YARN_VERSION}" \
    && corepack --version && pnpm --version && yarn --version

# mise (polyglot tool-version manager): the pinned release binary for
# the build architecture (amd64 / arm64), checked against its SHA-256.
# Phase 2 (#568) wires `mise install` into the workspace bootstrap so
# .tool-versions / .mise.toml is honored. Bump MISE_VERSION and both
# checksums together (the release's SHASUMS256.txt lists them).
ENV MISE_VERSION=${MISE_VERSION}
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; sha="${MISE_SHA256_AMD64}" ;; \
      arm64) arch=arm64; sha="${MISE_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /usr/local/bin/mise \
      "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-${arch}"; \
    echo "${sha}  /usr/local/bin/mise" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/mise; \
    mise --version

# Dedicated unprivileged user. uid 1001 matches DockerDriver's
# `--user 1001:1001` flag. Home is on the writable tmpfs the driver
# mounts at /home/mergecrew, so we don't need to ship a populated home.
RUN groupadd --system --gid 1001 mergecrew \
    && useradd --system --uid 1001 --gid 1001 \
        --no-create-home --home-dir /home/mergecrew \
        --shell /bin/bash mergecrew

# Workspace mount target. The DockerDriver bind-mounts the host workspace
# here. mode 0775 lets the agent's process write while keeping the dir
# group-readable for future debugging hooks.
RUN mkdir -p /workspace \
    && chown 1001:1001 /workspace \
    && chmod 0775 /workspace

# The sandbox runs as whatever uid the driver picks (often without a
# passwd entry, so no home of its own), with a read-only root and a
# writable tmpfs at /home/mergecrew. Point HOME there, keep mise's
# installs there too, and put its shims first on PATH so the versions a
# repo pins in .tool-versions / .mise.toml win over the image's.
ENV HOME=/home/mergecrew \
    MISE_DATA_DIR=/home/mergecrew/.local/share/mise \
    MISE_TRUSTED_CONFIG_PATHS=/workspace \
    MISE_YES=1
ENV PATH=/home/mergecrew/.local/share/mise/shims:/home/mergecrew/.local/bin:${PATH}

USER mergecrew
WORKDIR /workspace

# tini reaps zombies; the actual command is supplied by the
# DockerDriver (it overrides with `sh -c 'while true; do sleep 3600; done'`).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash"]
