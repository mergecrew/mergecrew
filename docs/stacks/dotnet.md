# .NET projects

How to set up a C#, F# or VB project: the image to build, the commands to configure, and the settings most .NET repos need.

Runner settings live in the `runner:` and `build:` blocks of your project's lifecycle YAML. Edit it under **Project → Lifecycle**, or commit a `mergecrew.yaml` to the repo root. A committed file replaces the whole lifecycle, so it needs the full file; the snippets below show only the blocks that matter here.

## Which image should I use?

There's no stock .NET image. Build one on Microsoft's SDK image:

```dockerfile
FROM mcr.microsoft.com/dotnet/sdk:10.0
RUN apt-get update && apt-get install -y --no-install-recommends bash git tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 1001 mergecrew \
 && useradd --system --uid 1001 --gid 1001 --no-create-home --shell /bin/bash mergecrew \
 && mkdir -p /workspace && chown 1001:1001 /workspace && chmod 0775 /workspace
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 HOME=/home/mergecrew
USER mergecrew
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash"]
```

Use the SDK version your projects target. Push the image to your registry and point the project at it:

```yaml
runner:
  image: ghcr.io/acme/runner-dotnet:10.0
```

Sandboxes only pull from registries the operator allows (`RUNNER_SANDBOX_IMAGE_REGISTRIES`; by default Docker Hub official images and Mergecrew's own). Ask your operator to add yours. See [runners](../runners.md) for the full image contract.

## What commands does Mergecrew run?

A `.sln`, `.slnx`, `.csproj`, `.fsproj` or `.vbproj` file in the repo root marks a .NET project (it wins over a root `package.json`).

| Step              | Command                             |
| ----------------- | ----------------------------------- |
| Install           | `dotnet restore`                    |
| Typecheck         | `dotnet build --no-restore`         |
| Lint              | `dotnet format --verify-no-changes` |
| Unit tests        | `dotnet test`                       |
| Integration tests | none                                |

If the repo root has more than one project or solution file, `dotnet` can't pick one: override the commands to name it. An override replaces the detected command completely:

```yaml
build:
  commands:
    typecheck: { cmd: dotnet, args: [build, MyApp.sln, --no-restore] }
    test: { cmd: dotnet, args: [test, MyApp.sln] }
```

Add an `integration` command if you have a separate suite.

The sandbox's root filesystem is read-only. NuGet packages go to the home directory, a scratch area wiped after every step, so each step restores again. `bin/` and `obj/` land in the checkout; keep them in `.gitignore`.

## How does the sandbox reach NuGet?

Sandboxes have no network unless the project asks for it:

```yaml
runner:
  egress:
    allow:
      - api.nuget.org
```

Add your private feed if you use one. The operator also has to set up the egress network that enforces the list. Without it the sandbox stays offline. See [runners](../runners.md).

## How much CPU and memory do I get?

Ask with `runner.resources`. Requests above the operator's ceilings are lowered to them (by default 2 CPUs and 2 GiB):

```yaml
runner:
  resources: { cpu: 2, memory: 2Gi, timeout: 30m }
```

Only Linux builds run. Windows-only MSBuild targets won't work.

## Related

- [Runners](../runners.md): sandbox, images, egress and ceilings
- Other stacks: [Node](node.md), [Python](python.md), [Java](java.md), [Go](go.md), [Ruby](ruby.md)
