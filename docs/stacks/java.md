# Java projects

How to set up a Maven or Gradle project: which runner image to use, the commands Mergecrew runs, and the settings most JVM repos need.

Runner settings live in the `runner:` and `build:` blocks of your project's lifecycle YAML. Edit it under **Project → Lifecycle**, or commit a `mergecrew.yaml` to the repo root. A committed file replaces the whole lifecycle, so it needs the full file; the snippets below show only the blocks that matter here.

## Which image should I use?

`ghcr.io/mergecrew/runner-java:25` has Temurin JDK 25, Maven 3.10 and Gradle 9.

```yaml
runner:
  image: ghcr.io/mergecrew/runner-java:25
```

If your Gradle wrapper pins its own Gradle version, `./gradlew` downloads it on the first run. Without a committed wrapper, the image's `gradle` runs instead.

## What commands does Mergecrew run?

A `pom.xml` marks a Maven project. A `gradlew`, `build.gradle` or `build.gradle.kts` marks a Gradle project, run through `./gradlew` when the repo has the wrapper and `gradle` otherwise. Maven wins when both are present.

| Step              | Maven                          | Gradle                      |
| ----------------- | ------------------------------ | --------------------------- |
| Install           | `mvn -B -q dependency:resolve` | `./gradlew dependencies`    |
| Typecheck         | `mvn -B -q compile`            | `./gradlew check -x test`   |
| Lint              | `mvn -B -q spotless:check`     | `./gradlew spotlessCheck`   |
| Unit tests        | `mvn -B -q test`               | `./gradlew test`            |
| Integration tests | `mvn -B -q verify`             | `./gradlew integrationTest` |

Without `gradlew`, the Gradle commands are the same with `gradle` in place of `./gradlew`.

Lint assumes the Spotless plugin. If you use something else, or your tasks have other names, override them. An override replaces the detected command completely:

```yaml
build:
  commands:
    lint: { cmd: ./gradlew, args: [checkstyleMain] }
    integration: { cmd: ./gradlew, args: [smokeTest] }
```

## Where do dependencies go?

The sandbox's root filesystem is read-only. Only the repo checkout, `/tmp` and the home directory are writable, and the home directory is a 512 MB scratch area wiped after every step. Large builds can fill it. To keep Maven's downloads in the checkout instead, commit a `.mvn/maven.config` with:

```
-Dmaven.repo.local=.m2/repository
```

For Gradle, add `--gradle-user-home .gradle-home` to your command overrides. Add `.m2/` or `.gradle-home/` to `.gitignore` so agents don't commit them.

## How does the sandbox reach Maven Central?

Sandboxes have no network unless the project asks for it:

```yaml
runner:
  egress:
    allow:
      - repo.maven.apache.org
      - repo1.maven.org
      - '*.gradle.org' # Gradle wrapper and plugin portal
```

Add your private repository host if you use one. The operator also has to set up the egress network that enforces the list. Without it the sandbox stays offline. See [runners](../runners.md).

## How much CPU and memory do I get?

Ask with `runner.resources`. Requests above the operator's ceilings are lowered to them (by default 2 CPUs and 2 GiB). The JVM sizes its heap from the container's memory, so give non-trivial builds as much as your operator allows:

```yaml
runner:
  resources: { cpu: 2, memory: 2Gi, timeout: 30m }
```

## Related

- [Runners](../runners.md): sandbox, images, egress and ceilings
- Other stacks: [Node](node.md), [Python](python.md), [Go](go.md), [Ruby](ruby.md), [.NET](dotnet.md)
