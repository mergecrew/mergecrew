# Roadmap

This page describes where Mergecrew is heading. Specific tasks, bugs and their order live in [GitHub issues](https://github.com/mergecrew/mergecrew/issues). For what works today, read [Concepts](concepts.md) and [Guardrails](guardrails.md).

## Direction

- **A smoother first run.** Setup that only counts a step done when it really works, clearer errors when the GitHub App or a model provider is misconfigured, and stack detection beyond JavaScript projects.
- **Guardrails that act, not just record.** Inbox decisions that merge or close the pull request, a real Shipped status and rollback for changes released with Build release, alerts as spend nears the monthly limit, and anomaly thresholds you can tune per project.
- **Evals that test the agents.** Score planner and reviewer fixtures properly, and run fixtures through the real agent loop and tools, not a single model call.
- **More places to work.** Code hosts beyond GitHub, more ways to run agent steps on your own infrastructure, and projects that span more than one repository.
- **Editing the team visually.** A drag-and-drop lifecycle editor next to the YAML, and your own skills defined by a schema.
- **Larger organizations.** Single sign-on and user provisioning (SAML, SCIM), customer-managed encryption keys and audit-log streaming.

## Principles

- **Production stays a human decision.** Agents can't deploy to production, and no setting changes that.
- **Small, reversible changes.** One task per run and one pull request per change, every one easy to revert.
- **Your code, your pipeline.** Mergecrew works in your repo and triggers your CI. It doesn't replace either.
- **Dogfood first.** Mergecrew runs on its own repository before a feature is called done.

## Get involved

- [Open issues](https://github.com/mergecrew/mergecrew/issues): pick one up or report a problem
- [Discussions](https://github.com/mergecrew/mergecrew/discussions): propose a larger change before writing code
- [Development](development.md): run Mergecrew locally and send a pull request
