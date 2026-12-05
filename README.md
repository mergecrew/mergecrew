# Mergecrew

> A crew of AI agents that works on your repo every day — plans, codes, reviews, deploys to dev — and waits for you to approve before anything reaches production.

[![CI](https://github.com/mergecrew/mergecrew/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mergecrew/mergecrew/actions/workflows/ci.yml)
[![license: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![status: alpha](https://img.shields.io/badge/status-alpha-orange.svg)](#status)
[![docs](https://img.shields.io/badge/docs-read-green.svg)](docs/README.md)
[![Discussions](https://img.shields.io/badge/discussions-ask-blueviolet?logo=github)](https://github.com/mergecrew/mergecrew/discussions)

<a href="docs/assets/screenshots/06-live.light.desktop.png">
  <img src="docs/assets/screenshots/06-live.light.desktop.png" alt="The Live page: each active run is a lane showing the planner, coder and reviewer agents, with the one at work highlighted." />
</a>

Mergecrew is open source and self-hostable. You connect a GitHub repo, give it an LLM key and a dev environment, and it runs on a schedule:

```mermaid
flowchart LR
    Task([Task or schedule]) --> Plan[Planner]
    Plan --> Code[Coder]
    Code --> Review{Reviewer}
    Review -- changes needed --> Code
    Review -- approved --> PR[Pull request<br/>+ dev deploy]
    PR --> Merge{You review<br/>and merge}
    Merge --> Promote{You promote}
    Promote --> Prod[Production]
```

- **It runs on its own.** Work happens on a schedule against your real repo, picking up tasks from your backlog.
- **You stay in charge of production.** Agents can open PRs and deploy to dev. Only a human can promote to prod.
- **It shows its work.** Every run has a readable story: the plan, the diff, the review, what it cost.
- **It has limits.** Monthly spend limit, pause buttons, blast-radius limits and a risk-score gate are on hand from day one.
- **Bring your own model and runner.** Anthropic, OpenAI, AWS Bedrock or a local Ollama model. Run agent steps on the built-in runner or on your own machines.

## Try it in 5 minutes

You need Docker. No API keys.

```bash
git clone https://github.com/mergecrew/mergecrew.git
cd mergecrew
docker compose -f docker-compose.full.yml up
```

Open <http://localhost:3000>. You're signed in as a demo user. Open the **Demo SaaS** project to look around a finished run; a short tour shows you the way. Agents run in demo mode, so nothing calls a real model. When you're ready, click **Set up your own project →**.

Next: [Getting started](docs/getting-started.md) walks you from the demo to your own repo.

## What it looks like

<table>
  <tr>
    <td width="50%">
      <a href="docs/assets/screenshots/06-timeline.light.desktop.png"><img src="docs/assets/screenshots/06-timeline.light.desktop.png" alt="A finished run: the planner's plan, then the coder and reviewer steps, each with time and cost." /></a>
      <p><strong>Run story</strong> — what each agent did, in plain words, with time and cost per step.</p>
    </td>
    <td width="50%">
      <a href="docs/assets/screenshots/07-digest.light.desktop.png"><img src="docs/assets/screenshots/07-digest.light.desktop.png" alt="The daily digest listing one change with its risk level and cost." /></a>
      <p><strong>Digest</strong> — a daily summary of what the agents changed, with risk and cost.</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="docs/assets/screenshots/10-lifecycle.light.desktop.png"><img src="docs/assets/screenshots/10-lifecycle.light.desktop.png" alt="The lifecycle page listing the coder, planner and reviewer agents and their skills." /></a>
      <p><strong>Lifecycle</strong> — your agents, their skills, workflows and gates. Start from a template, edit in the UI or as YAML.</p>
    </td>
    <td width="50%">
      <a href="docs/assets/screenshots/02-today.light.desktop.png"><img src="docs/assets/screenshots/02-today.light.desktop.png" alt="The Today page with a setup checklist, project list and monthly spend limit." /></a>
      <p><strong>Today</strong> — setup checklist, your projects, pending approvals and spend.</p>
    </td>
  </tr>
</table>

More in [`docs/assets/screenshots/`](docs/assets/screenshots/).

## Documentation

|                                            |                                                       |
| ------------------------------------------ | ----------------------------------------------------- |
| [Getting started](docs/getting-started.md) | Demo, then your own project                           |
| [Concepts](docs/concepts.md)               | Projects, runs, agents, lifecycle, digest             |
| [Connect a repo](docs/connect-repo.md)     | GitHub App and deploy targets                         |
| [LLM providers](docs/llm-providers.md)     | Anthropic, OpenAI, Bedrock, Ollama                    |
| [Runners](docs/runners.md)                 | Where agent steps run, and bringing your own          |
| [Guardrails](docs/guardrails.md)           | Spend limit, pause, blast radius, risk gate, rollback |
| [Self-hosting](docs/self-hosting.md)       | Running your own instance                             |
| [Development](docs/development.md)         | Hacking on Mergecrew itself                           |

The full index is in [docs/README.md](docs/README.md).

## How it's built

A TypeScript monorepo: NestJS services (`api`, `orchestrator`, `runner`, `worker-cron`), a Next.js web app, Postgres with row-level security per org, Redis/BullMQ for durable queues, and agents built on [LangGraph.js](https://github.com/langchain-ai/langgraphjs). Each agent step's commands run in their own sandbox container. See [Architecture](docs/internals/architecture.md).

## Status

**Alpha.** The core loop works end to end. APIs and the database schema can still change between alpha versions without a migration path.

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and [Development](docs/development.md), then look for [`good first issue`](https://github.com/mergecrew/mergecrew/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22). For changes to agent behaviour, tenant isolation or the approval gate, open a [Discussion](https://github.com/mergecrew/mergecrew/discussions) first.

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## Sponsors

Running agents every day costs real money in model credits. If you'd like to help with credits, hosting or a sponsorship, see [SPONSORS.md](SPONSORS.md).

## License

[Apache 2.0](LICENSE)
