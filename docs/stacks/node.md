# Node projects

How to set up a JavaScript or TypeScript project: which runner image to use, the commands Mergecrew runs, and the settings most Node repos need.

Runner settings live in the `runner:` and `build:` blocks of your project's lifecycle YAML. Edit it under **Project → Lifecycle**, or commit a `mergecrew.yaml` to the repo root. A committed file replaces the whole lifecycle, so it needs the full file; the snippets below show only the blocks that matter here.

## Which image should I use?

| Your repo uses      | Image                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------- |
| npm or Yarn classic | `ghcr.io/mergecrew/runner-node:26` (Node 26, npm, Yarn 1, corepack)                         |
| pnpm                | `ghcr.io/mergecrew/runner-polyglot:lts` (Node 26 with pnpm and Yarn installed, plus Python) |

`runner-node` doesn't put `pnpm` on the path, and the sandbox's root filesystem is read-only, so `corepack enable` can't add it. Use the polyglot image, or call pnpm through corepack in your command overrides (`cmd: corepack`, `args: [pnpm, install, --frozen-lockfile]`).

```yaml
runner:
  image: ghcr.io/mergecrew/runner-node:26
```

Without `runner.image`, steps use the operator's default image.

## What commands does Mergecrew run?

A `package.json` at the repo root marks a Node project. The lockfile picks the package manager: `pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, anything else → npm.

| Step              | Command                                                                        |
| ----------------- | ------------------------------------------------------------------------------ |
| Install           | `npm ci`, `pnpm install --frozen-lockfile` or `yarn install --frozen-lockfile` |
| Typecheck         | `<pm> run typecheck`                                                           |
| Lint              | `<pm> run lint`                                                                |
| Unit tests        | `<pm> run test`                                                                |
| Integration tests | `<pm> run test:integration`                                                    |

If a script doesn't exist, that step fails. Add the script, or override the command. An override replaces the detected command completely:

```yaml
build:
  commands:
    typecheck: { cmd: pnpm, args: [exec, tsc, --noEmit] }
    test: { cmd: pnpm, args: [exec, vitest, run] }
```

## How does the sandbox reach npm?

Sandboxes have no network unless the project asks for it. List the registry so installs work:

```yaml
runner:
  egress:
    allow:
      - registry.npmjs.org
      - registry.yarnpkg.com # Yarn classic
```

The operator also has to set up the egress network that enforces the list. Without it the sandbox stays offline. See [runners](../runners.md).

## How much CPU and memory do I get?

Ask with `runner.resources`. Requests above the operator's ceilings are lowered to them (by default 2 CPUs and 2 GiB):

```yaml
runner:
  resources: { cpu: 2, memory: 2Gi, timeout: 30m }
```

Everything outside the repo checkout, `/tmp` and the home directory is read-only. `node_modules` lives in the checkout, so make sure it's in `.gitignore`.

## Related

- [Runners](../runners.md): sandbox, images, egress and ceilings
- [Connect a repo](../connect-repo.md#deploy-targets): deploy targets for Vercel, Netlify and others
- Other stacks: [Python](python.md), [Java](java.md), [Go](go.md), [Ruby](ruby.md), [.NET](dotnet.md)
