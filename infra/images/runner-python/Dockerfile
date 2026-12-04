# Per-run workspace image for Python stacks (#567).
# See docs/runners.md#runner-workspace-images for the contract every
# workspace image must meet (non-root mergecrew user uid 1001,
# /workspace writable, required tools).

# Docker Hub's python tag pattern puts `slim` BEFORE the distro
# codename (`python:3.14.10-slim-trixie`), unlike Node which uses
# `node:<major>-<codename>-slim`. Getting these reversed yields a "not
# found" from the registry — caught when the publish-runner-images
# workflow tried to ship the python image on 2026-05-26 (run
# 26431592221).
ARG PYTHON_TAG=3.14.10-slim-trixie
FROM python:${PYTHON_TAG}

ARG MISE_VERSION=v2026.11.14
ARG MISE_SHA256_AMD64=6fa596291e9758106f761fea4f8e7fac6c3e7ff4714d5c0b9a76e16068db14f6
ARG MISE_SHA256_ARM64=7bd3b2d5ffff077a7662ba186c09600e5b40c1eee9df0c264ed67642ce0a8698

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        tini \
    && rm -rf /var/lib/apt/lists/*

# Python toolchain: uv (Astral's fast resolver), poetry, plus the
# linters / typecheckers the cookbook references. Pinned so a rebuild
# doesn't silently change what tenant builds run with.
ARG PIP_VERSION=26.3
ARG UV_VERSION=0.13.12
ARG POETRY_VERSION=2.5.2
ARG MYPY_VERSION=2.4.1
ARG RUFF_VERSION=0.17.6
ARG PYTEST_VERSION=9.2.0
ARG BLACK_VERSION=26.10.1
RUN pip install --no-cache-dir "pip==${PIP_VERSION}" \
    && pip install --no-cache-dir \
        "uv==${UV_VERSION}" \
        "poetry==${POETRY_VERSION}" \
        "mypy==${MYPY_VERSION}" \
        "ruff==${RUFF_VERSION}" \
        "pytest==${PYTEST_VERSION}" \
        "black==${BLACK_VERSION}"

# mise: pinned release binary for the build architecture, checksum-verified.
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
