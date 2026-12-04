# Mergecrew docs

New here? Read [Getting started](getting-started.md), then [Concepts](concepts.md).

## Use Mergecrew

- [Getting started](getting-started.md) — try the demo, then set up your own project
- [Concepts](concepts.md) — orgs, projects, runs, agents, lifecycle, digest and approval
- [Connect a repo](connect-repo.md) — the GitHub App and dev deploy targets
- [LLM providers](llm-providers.md) — add a model provider and choose models
- [Runners](runners.md) — where agent steps run, and how to bring your own runner
- [Guardrails](guardrails.md) — spend limit, pause, dry run, blast radius, risk gate, rollback
- [Evals](evals.md) — measure agent quality and compare configurations
- [Stack guides](stacks/) — [Node](stacks/node.md) · [Python](stacks/python.md) · [Java](stacks/java.md) · [Go](stacks/go.md) · [Ruby](stacks/ruby.md) · [.NET](stacks/dotnet.md)

## Run Mergecrew

- [Self-hosting](self-hosting.md) — deploy your own instance, configure it, keep it running
- [Troubleshooting](troubleshooting.md) — what common failures mean and how to fix them

## Build Mergecrew

- [Development](development.md) — run it locally and work on the code
- [Architecture](internals/architecture.md) — services, a run end to end, agents, queues, adapters
- [Data model](internals/data-model.md) — core tables and per-org isolation
- [Security](internals/security.md) — threat model, credentials, runner isolation
- [Architecture decisions](adrs/README.md) — why things are the way they are
- [API reference](openapi.json) — OpenAPI spec for the REST API
- [Roadmap](roadmap.md)

## Writing docs

Describe what the product does today, in plain words. When you change behaviour, update the page in the same PR. Screenshots in [`assets/screenshots/`](assets/screenshots/) are regenerated with `pnpm screenshots` (see [scripts/screenshots](../scripts/screenshots/README.md)).
