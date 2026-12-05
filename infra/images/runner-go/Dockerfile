# Per-run workspace image for Go stacks (#567).
# See docs/runners.md#runner-workspace-images for the contract.

ARG GO_TAG=1.27.4-trixie
FROM golang:${GO_TAG}

ARG MISE_VERSION=v2026.11.14
ARG MISE_SHA256_AMD64=6fa596291e9758106f761fea4f8e7fac6c3e7ff4714d5c0b9a76e16068db14f6
ARG MISE_SHA256_ARM64=7bd3b2d5ffff077a7662ba186c09600e5b40c1eee9df0c264ed67642ce0a8698
# golangci-lint v2 (v1 is end-of-life). v2 reads a new config format:
# repos with a v1 `.golangci.yml` need `golangci-lint migrate`, or can
# pin v1 through mise in `.tool-versions`.
ARG GOLANGCI_LINT_VERSION=2.15.0
ARG GOLANGCI_LINT_SHA256_AMD64=9b7fe6a6bf6334b98decf8d86b11415ea7889afdabdd1959fdce23af2a9ebcea
ARG GOLANGCI_LINT_SHA256_ARM64=b4d8f17068b35ee6060cc2f69a16fb48740d706fbba81661c318649c114a6998

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        tini \
    && rm -rf /var/lib/apt/lists/*

# golangci-lint: the release tarball for the build architecture,
# checked against its SHA-256 (from the release's checksums file).
RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) sha="${GOLANGCI_LINT_SHA256_AMD64}" ;; \
      arm64) sha="${GOLANGCI_LINT_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    name="golangci-lint-${GOLANGCI_LINT_VERSION}-linux-${arch}"; \
    curl -fsSLo /tmp/golangci-lint.tar.gz \
      "https://github.com/golangci/golangci-lint/releases/download/v${GOLANGCI_LINT_VERSION}/${name}.tar.gz"; \
    echo "${sha}  /tmp/golangci-lint.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/golangci-lint.tar.gz -C /tmp; \
    install -m 0755 "/tmp/${name}/golangci-lint" /usr/local/bin/golangci-lint; \
    rm -rf /tmp/golangci-lint.tar.gz "/tmp/${name}"; \
    golangci-lint --version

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

# Go writes its module and build caches under GOPATH and the user cache
# dir. /go is on the read-only root, so keep both in the home tmpfs (or
# in a `runner.cache.paths` mount, see docs/stacks/go.md).
ENV GOPATH=/home/mergecrew/go \
    GOMODCACHE=/home/mergecrew/go/pkg/mod \
    GOCACHE=/home/mergecrew/.cache/go-build
ENV PATH=/home/mergecrew/go/bin:${PATH}

USER mergecrew
WORKDIR /workspace

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash"]
