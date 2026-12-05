# Catch-all polyglot image (#567). The fallback when a project doesn't
# fit a single-stack image cleanly. Carries Node + Python preinstalled;
# Go and Java are available on-demand via mise + `.tool-versions`.
# Size budget is intentionally generous (≤ 1.5 GB compressed) — single-
# stack images are the right choice when cold-start matters.

ARG DEBIAN_TAG=trixie-20261123-slim
FROM debian:${DEBIAN_TAG}

ARG MISE_VERSION=v2026.11.14
ARG MISE_SHA256_AMD64=6fa596291e9758106f761fea4f8e7fac6c3e7ff4714d5c0b9a76e16068db14f6
ARG MISE_SHA256_ARM64=7bd3b2d5ffff077a7662ba186c09600e5b40c1eee9df0c264ed67642ce0a8698
ARG NODE_MAJOR=26
ARG COREPACK_VERSION=0.36.0

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        gnupg \
        tini \
        unzip \
        build-essential \
        python3 \
        python3-venv \
        python3-pip \
    && rm -rf /var/lib/apt/lists/*

# Node via NodeSource, plus pinned package managers. Node 25+ no longer
# bundles corepack, so install it from npm (dropping its pnpm/yarn shims
# in favour of the pinned CLIs below).
ARG PNPM_VERSION=11.29.0
ARG YARN_VERSION=1.22.22
RUN curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "corepack@${COREPACK_VERSION}" \
    && rm -f /usr/bin/pnpm /usr/bin/pnpx /usr/bin/yarn /usr/bin/yarnpkg \
    && npm install -g "pnpm@${PNPM_VERSION}" "yarn@${YARN_VERSION}" \
    && corepack --version \
    && node --version && pnpm --version && yarn --version

# Python tooling (uv + poetry + linters) for the same out-of-the-box
# experience as runner-python, pinned to the same versions. Debian's
# python3 (3.13 on trixie) is externally managed, hence the flag, and
# ships its own `packaging` without pip metadata, which pip can't
# upgrade in place: --ignore-installed puts the tools' dependencies in
# /usr/local next to Debian's copies instead.
ARG UV_VERSION=0.13.12
ARG POETRY_VERSION=2.5.2
ARG MYPY_VERSION=2.4.1
ARG RUFF_VERSION=0.17.6
ARG PYTEST_VERSION=9.2.0
RUN pip install --no-cache-dir --break-system-packages --ignore-installed \
        "uv==${UV_VERSION}" \
        "poetry==${POETRY_VERSION}" \
        "mypy==${MYPY_VERSION}" \
        "ruff==${RUFF_VERSION}" \
        "pytest==${PYTEST_VERSION}"

# mise (pinned release binary, checksum-verified); Go / Java are
# installed by the workspace bootstrap when `.tool-versions` calls for
# them (#568).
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

RUN groupadd --system --gid 1001 mergecrew \
    && useradd --system --uid 1001 --gid 1001 \
        --no-create-home --home-dir /home/mergecrew \
        --shell /bin/bash mergecrew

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

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash"]
