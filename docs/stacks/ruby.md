# Ruby projects

How to set up a Ruby or Rails project: the image to build, the commands Mergecrew runs, and the settings most Ruby repos need.

Runner settings live in the `runner:` and `build:` blocks of your project's lifecycle YAML. Edit it under **Project → Lifecycle**, or commit a `mergecrew.yaml` to the repo root. A committed file replaces the whole lifecycle, so it needs the full file; the snippets below show only the blocks that matter here.

## Which image should I use?

There's no stock Ruby image. Build a small one on the official Ruby image, which already has Git and a compiler for native gems:

```dockerfile
FROM ruby:3.4
RUN apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 1001 mergecrew \
 && useradd --system --uid 1001 --gid 1001 --no-create-home --shell /bin/bash mergecrew \
 && mkdir -p /workspace && chown 1001:1001 /workspace && chmod 0775 /workspace
# The sandbox's root filesystem is read-only: install gems into the checkout.
ENV BUNDLE_PATH=/workspace/vendor/bundle HOME=/home/mergecrew
USER mergecrew
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bash"]
```

Push it to your registry and point the project at it:

```yaml
runner:
  image: ghcr.io/acme/runner-ruby:3.4
```

Sandboxes only pull from registries the operator allows (`RUNNER_SANDBOX_IMAGE_REGISTRIES`; by default Docker Hub official images and Mergecrew's own). Ask your operator to add yours. Add `vendor/bundle/` to `.gitignore` so agents don't commit installed gems. See [runners](../runners.md) for the full image contract.

## What commands does Mergecrew run?

A `Gemfile` at the repo root marks a Ruby project. When the repo also has a root `package.json`, Ruby wins if it's a Rails or Rack app (`config.ru`, `bin/rails` or `config/application.rb`); otherwise, as in a React Native app with a `Gemfile` for CocoaPods, it's a Node project. The front-end packages of a Rails app aren't installed for you: add them to `runner.setup` (for example `yarn install --frozen-lockfile`).

| Step              | Command               |
| ----------------- | --------------------- |
| Install           | `bundle install`      |
| Typecheck         | none                  |
| Lint              | `bundle exec rubocop` |
| Unit tests        | `bundle exec rspec`   |
| Integration tests | none                  |

An override replaces the detected command completely:

```yaml
build:
  commands:
    typecheck: { cmd: bundle, args: [exec, srb, tc] }
    test: { cmd: bundle, args: [exec, rails, test] }
```

## How does the sandbox reach RubyGems?

Sandboxes have no network unless the project asks for it:

```yaml
runner:
  egress:
    allow:
      - rubygems.org
      - index.rubygems.org
```

Add your private gem source if you use one. The operator also has to set up the egress network that enforces the list. Without it the sandbox stays offline. See [runners](../runners.md).

## How much CPU and memory do I get?

Ask with `runner.resources`. Requests above the operator's ceilings are lowered to them (by default 2 CPUs and 2 GiB):

```yaml
runner:
  resources: { cpu: 2, memory: 2Gi, timeout: 30m }
```

## Related

- [Runners](../runners.md): sandbox, images, egress and ceilings
- Other stacks: [Node](node.md), [Python](python.md), [Java](java.md), [Go](go.md), [.NET](dotnet.md)
