# Per-run workspace image for Java stacks (#567).
# Ships Temurin 25 (LTS) + Maven + Gradle so both major build systems work
# out of the box. See docs/runners.md#runner-workspace-images.

ARG JDK_TAG=25.0.5.1_2-jdk-noble
FROM eclipse-temurin:${JDK_TAG}

ARG MISE_VERSION=v2026.11.14
ARG MISE_SHA256_AMD64=6fa596291e9758106f761fea4f8e7fac6c3e7ff4714d5c0b9a76e16068db14f6
ARG MISE_SHA256_ARM64=7bd3b2d5ffff077a7662ba186c09600e5b40c1eee9df0c264ed67642ce0a8698
ARG MAVEN_VERSION=3.10.2
ARG MAVEN_SHA512=57d2db6b37e7582119137ade544557bba741b29e62109ef81539a2bdfd6d0e641fdd5d8edb014af1816d0510deac6fac8f347433b3a1aa36316ba85aa77b8119
ARG GRADLE_VERSION=9.9.3
ARG GRADLE_SHA256=4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        tini \
        unzip \
    && rm -rf /var/lib/apt/lists/*

# Maven (arch-independent Apache tarball), checked against its SHA-512.
RUN curl -fsSLo /tmp/maven.tar.gz "https://archive.apache.org/dist/maven/maven-3/${MAVEN_VERSION}/binaries/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
    && echo "${MAVEN_SHA512}  /tmp/maven.tar.gz" | sha512sum -c - \
    && tar -xzf /tmp/maven.tar.gz -C /opt \
    && rm /tmp/maven.tar.gz \
    && ln -s "/opt/apache-maven-${MAVEN_VERSION}/bin/mvn" /usr/local/bin/mvn \
    && mvn --version

# Gradle (arch-independent distribution zip), checked against its SHA-256.
RUN curl -fsSL "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" -o /tmp/gradle.zip \
    && echo "${GRADLE_SHA256}  /tmp/gradle.zip" | sha256sum -c - \
    && unzip -q /tmp/gradle.zip -d /opt \
    && ln -s "/opt/gradle-${GRADLE_VERSION}/bin/gradle" /usr/local/bin/gradle \
    && rm /tmp/gradle.zip \
    && gradle --version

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
