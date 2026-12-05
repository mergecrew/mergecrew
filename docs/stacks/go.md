# Go projects

How to set up a Go module: which runner image to use, the commands Mergecrew runs, and the settings most Go repos need.

Runner settings live in the `runner:` and `build:` blocks of your project's lifecycle YAML. Edit it under **Project → Lifecycle**, or commit a `mergecrew.yaml` to the repo root. A committed file replaces the whole lifecycle, so it needs the full file; the snippets below show only the blocks that matter here.

## Which image should I use?

`ghcr.io/mergecrew/runner-go:1.27` has Go 1.27 with the C toolchain, and golangci-lint v2.

```yaml
runner:
  image: ghcr.io/mergecrew/runner-go:1.27
  cache:
    paths:
      - ~/go/pkg/mod
      - ~/.cache/go-build
```

The sandbox's root filesystem is read-only, so the image keeps `GOPATH`, the module cache (`GOMODCACHE`) and the build cache (`GOCACHE`) in the home directory: `~/go`, `~/go/pkg/mod` and `~/.cache/go-build`. The home directory is a 512 MB scratch area wiped after every step, so the `cache` entries are optional but keep downloads and builds between steps and runs, and out of that 512 MB.

golangci-lint v2 reads a new config format. If your repo has a v1 `.golangci.yml`, run `golangci-lint migrate` or override the lint command.

## What commands does Mergecrew run?

A `go.mod` at the repo root marks a Go project.

| Step              | Command             |
| ----------------- | ------------------- |
| Install           | `go mod download`   |
| Typecheck         | `go build ./...`    |
| Lint              | `golangci-lint run` |
| Unit tests        | `go test ./...`     |
| Integration tests | none                |

`go build` doubles as the typecheck, since type errors fail the build. An override replaces the detected command completely:

```yaml
build:
  commands:
    lint: { cmd: sh, args: [-c, 'go vet ./... && golangci-lint run'] }
    test: { cmd: go, args: [test, -race, ./...] }
    integration: { cmd: go, args: [test, -tags=integration, ./...] }
```

If your Makefile already wraps these, call it: `{ cmd: make, args: [test] }`.

## How does the sandbox reach the module proxy?

Sandboxes have no network unless the project asks for it:

```yaml
runner:
  egress:
    allow:
      - proxy.golang.org
      - sum.golang.org
```

The operator also has to set up the egress network that enforces the list. Without it the sandbox stays offline. See [runners](../runners.md).

## How much CPU and memory do I get?

Ask with `runner.resources`. Requests above the operator's ceilings are lowered to them (by default 2 CPUs and 2 GiB):

```yaml
runner:
  resources: { cpu: 2, memory: 2Gi, timeout: 30m }
```

## Related

- [Runners](../runners.md): sandbox, images, egress and ceilings
- Other stacks: [Node](node.md), [Python](python.md), [Java](java.md), [Ruby](ruby.md), [.NET](dotnet.md)
