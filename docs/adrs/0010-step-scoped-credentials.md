# ADR-0010: Step-scoped credentials for the runner

**Status:** Accepted — 2026-12-04.

## Context

The runner (`apps/runner`) executes agent steps for many organizations. Each step needs a few tenant secrets: the org's LLM provider keys, the project's tracker and error-tracker tokens, and a GitHub installation token to clone, push and open pull requests.

The simplest design gives the runner the deployment-wide keys that produce these secrets: `KMS_MASTER_KEY`, the GitHub App private key and an internal API token. The runner is also the service closest to code the agents write and run. We want the process that sits next to tenant code to hold as little as possible, and every secret it does receive to be limited to one step.

Constraints:

- [ADR-0009](0009-byo-agent-as-remote-sandbox-driver.md) keeps the agent loop on the deployment side, so the runner still needs real secrets for the step it is running.
- Local development must keep working without extra setup. The trial compose stack (`docker-compose.full.yml`) gives every service the same development KMS key, and has no GitHub App and no step credential key.
- Steps are retried and re-dispatched by the heartbeat sweeper, so a credential cannot be single-use; it can be bound to one dispatch.

## Decision

We will give each dispatched step a short-lived credential signed by the orchestrator, and the runner will trade it with the API for that step's secrets.

1. **Signing.** The orchestrator signs a credential into every `runner.step.instance` job and every re-dispatch. The format is `mcs1.<claims>.<HMAC-SHA256>`. The claims are the step, org and project ids, the dispatch generation and an expiry. The expiry is the step's own max lifetime plus 30 minutes: `RUNNER_SANDBOX_MAX_LIFETIME` (default 6 h) on the built-in runner, `RUNNER_REMOTE_STEP_MAX_MS` (default 1 h) on a bring-your-own runner, and never more than 12 hours. Each dispatch bumps the step's `credential_generation` before signing. The key is `MERGECREW_STEP_CREDENTIAL_KEY`, which only the orchestrator and the API hold (`packages/db/src/step-credential.ts`).
2. **Exchange.** The runner calls the API once per step:
   - `POST /v1/runner/steps/:stepId/credentials` returns the org's decrypted LLM provider keys, the project's tracker and error-tracker tokens and, for the GitHub Actions runner profile, the org's runner token.
   - `POST /v1/runner/steps/:stepId/installation-token` returns a GitHub installation token for the project's connected repository only, with an explicit permission set: contents, pull requests, issues, metadata, checks and statuses. It never includes `actions`, `workflows` or administration.
3. **Checks.** Both routes accept a credential only if its signature is valid, it has not expired, its step matches the path, its generation is the step's current one, that step is still `pending` or `running` in the claimed org and project, and the step's run hasn't finished. Both log what was issued (counts and names, never values).
4. **Runner environment.** The production runner no longer receives `KMS_MASTER_KEY`, the GitHub App private key or client secret, or `MERGECREW_INTERNAL_TOKEN`, and it no longer mounts `./secrets`. A runner that has `KMS_MASTER_KEY` decrypts tenant secrets itself (local development, and the trial stack). A runner that has the GitHub App private key mints installation tokens itself (local development with the App key in `.env`). The trial stack's runner has neither the App key nor step credentials, so it has no GitHub access; its demo project needs none.
5. **Bring-your-own runners.** The credential is never given to a runner agent. The supervisor uses it to authenticate the sandbox ops it dispatches to the agent.

## Consequences

**Good.**

- The runner can only obtain secrets for steps that are live right now, and only for the org and project the step belongs to.
- GitHub tokens are limited to one repository and cannot change workflow files, so a token taken from a step can't widen its own reach.
- The KMS key and the GitHub App key live in fewer processes: api, orchestrator and worker-cron hold the KMS key; api and orchestrator hold the App key.
- Every issue of a secret is an API log line tied to a step.
- The same generation binds the runner's writes about a step to its dispatch: a runner whose step was dispatched again can't change the step's status, output, totals or transcript, and the orchestrator ignores its reply (see [workflow engine § Crash & restart](../internals/architecture.md#workflow-engine)).

**Bad.**

- One more required production secret, `MERGECREW_STEP_CREDENTIAL_KEY`. `scripts/check-prod-env.sh` requires 32 or more characters and a value different from `SKILL_SIGNING_KEY`.
- The runner now depends on the API being up to start a step.
- api, orchestrator and runner must be deployed from the same release. Steps queued by an older orchestrator carry no credential and fail with a clear message; retrying the run fixes them.
- The runner still holds some deployment-wide values: `DATABASE_SYSTEM_URL`, email settings, deploy-provider tokens and AWS variables. Moving those behind the API is follow-up work.

## Alternatives considered

- **Keep the keys in the runner and rely on the sandbox.** Simpler, but the runner would hold more than any single step needs.
- **Per-step database rows with one-time tokens.** Single use breaks retries and heartbeat re-dispatch, and adds writes on every dispatch. An HMAC credential bound to the step's live status and dispatch generation gives the same scope with one counter column instead of a table.
- **Signed JWTs with a public key.** Only two services verify, and both are ours. A shared HMAC key is enough and keeps the format small.
- **A secrets broker (Vault or a cloud secret manager).** Strong, but a heavy dependency for a self-hosted project that runs on one VM. The API already owns decryption, so it acts as the broker.

## Realized in

- #1041: credential signing, the two API routes, the runner client (`apps/runner/src/step-credentials.ts`), the compose and preflight changes.
- #1070: GitHub Actions dev deploys. The installation token may add Actions and Deployments **read** when the project's dev target is a GitHub Actions workflow on the connected repository, and a third route, `POST /v1/runner/steps/:stepId/deploy-dispatch`, has the API start that stored workflow on a changeset branch. The runner still never gets Actions write.
- [Security § Secret handling](../internals/security.md) and [VM deploy § 6](../self-hosting.md#deploy-on-a-single-host) describe the result.
