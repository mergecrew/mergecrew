# Security

How Mergecrew protects tenants from each other, keeps secrets away from the code agents write, and limits what an agent can do. This page describes what the code enforces today. To report a vulnerability, see [SECURITY.md](../../SECURITY.md); please don't open a public issue.

Related pages: [data model](./data-model.md#multi-tenancy-with-rls) for row-level security, [runners](../runners.md) for choosing where steps run, [guardrails](../guardrails.md) for spend limits and human gates, and [self-hosting](../self-hosting.md) for deployment settings.

## Threat model

What we defend against, most important first:

1. **Cross-tenant access.** A user of org A reaches org B's data, by mistake or on purpose.
2. **Stolen provider keys.** BYOK LLM keys leak from the database, logs, error messages or a compromised process.
3. **Misused GitHub access.** A leaked installation token is used to change code outside the project's repo.
4. **Hostile code in a build.** An agent installs a malicious package, the package runs during a build, and tries to reach secrets, other tenants or the host.
5. **Skill abuse.** A misconfigured or malicious skill reads outside the workspace or calls arbitrary URLs.
6. **Prompt injection.** An issue, a web page or a document tells the agent to do something its operator didn't ask for.
7. **Ordinary web risks.** Session theft, CSRF, XSS, injection, IDOR.

Out of scope: nation-state attackers, side channels in the underlying hardware or cloud, and compliance certifications. Prompt injection is mitigated, not solved; the hard backstop is that nothing reaches production without a human (see [guardrails](../guardrails.md)).

## Credential map

Which service holds which secret in [`docker-compose.prod.yml`](../../docker-compose.prod.yml). Each service gets an explicit allowlist of environment variables, so a container only sees what its code reads.

```mermaid
flowchart TB
    web["<b>web</b><br/>session secret<br/>OAuth client secrets<br/>BFF trust token"]
    api["<b>api</b><br/>KMS master key<br/>GitHub App private key, webhook secrets<br/>step credential key (verifies)<br/>JWT secret, BFF trust token<br/>runner-agent ops signing key"]
    orch["<b>orchestrator</b><br/>KMS master key<br/>GitHub App private key<br/>step credential key (signs)"]
    cron["<b>worker-cron</b><br/>KMS master key"]
    runner["<b>runner</b><br/>skill signing key<br/>deploy-provider tokens<br/>per step: LLM keys, tracker tokens,<br/>repo-scoped GitHub token"]
    agent["<b>runner-agent</b> (org's machine)<br/>agent token<br/>per-step ops key"]
    policy["<b>docker-policy</b><br/>no secrets"]
    proxy["<b>docker-proxy</b><br/>Docker socket"]
    sandbox["<b>sandbox container</b><br/>no platform secrets"]

    web -- BFF trust token --> api
    orch -- signed step credential --> runner
    runner -- step credential --> api
    api -- per-step secrets --> runner
    api -- per-step ops key --> agent
    runner -- sandbox creates, pulls --> policy
    policy -- restricted Docker API --> proxy
    proxy --> sandbox
```

| Secret                                  | Held by                                | Used for                                                                                                                                          |
| --------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KMS_MASTER_KEY`                        | api, orchestrator, worker-cron         | Decrypting tenant secrets ([Encryption at rest](#encryption-at-rest)). worker-cron needs it for nightly evals.                                    |
| GitHub App private key                  | api, orchestrator                      | Minting installation tokens. In production it is a file readable only by their group.                                                             |
| `MERGECREW_STEP_CREDENTIAL_KEY`         | orchestrator (signs), api (verifies)   | [Step credentials](#step-credentials).                                                                                                            |
| `JWT_SECRET`                            | api, orchestrator                      | Signing session JWTs (api) and unsubscribe links in digest emails (orchestrator).                                                                 |
| `BFF_TRUST_TOKEN`                       | web, api                               | Lets the web app exchange a verified email for a session.                                                                                         |
| `AUTH_SECRET`, OAuth client secrets     | web                                    | The Auth.js session cookie and GitHub or Google sign-in.                                                                                          |
| `SKILL_SIGNING_KEY`                     | runner                                 | Signing high-impact skill calls (commit, push, deploy). Without it, production runners refuse those skills.                                       |
| Deploy-provider tokens, AWS credentials | runner                                 | Deploy adapters that use deployment-wide tokens.                                                                                                  |
| Database URLs, Redis password           | api, orchestrator, runner, worker-cron | `DATABASE_URL` and `DATABASE_SYSTEM_URL`; only the one-shot `migrate` container gets `DATABASE_MIGRATE_URL`. web has no database or Redis access. |

The sandbox containers get none of these. A sandbox starts from its own short environment allowlist ([`packages/sandbox-driver/src/env.ts`](../../packages/sandbox-driver/src/env.ts)), and the runner itself starts with a minimal environment and reads the rest from a file it deletes at boot ([`apps/runner/src/boot-env.ts`](../../apps/runner/src/boot-env.ts)).

## Authentication

**Users.**

- Sign-in is GitHub or Google OAuth through Auth.js in the web app ([`apps/web/src/auth.ts`](../../apps/web/src/auth.ts)), or an emailed magic link handled by the API. Only provider-verified email addresses are accepted, because accounts are linked by email.
- After sign-in the web app calls `POST /v1/auth/exchange` with the email and `BFF_TRUST_TOKEN`, and gets an API JWT (14 days). The JWT lives in an httpOnly cookie and is never exposed to browser JavaScript. The web app adds it as a bearer token when it proxies `/api/v1/*`.
- Sign-out bumps the user's token version, which revokes every JWT issued before it.
- On HTTPS deployments session cookies use `__Host-` names, so a sibling subdomain can't set them. Cookie-authenticated writes must come from the same site (`Sec-Fetch-Site` or `Origin`, [`apps/web/src/lib/request-origin.ts`](../../apps/web/src/lib/request-origin.ts)). The web app sets CSP, HSTS, `X-Frame-Options: DENY` and related headers ([`apps/web/next.config.mjs`](../../apps/web/next.config.mjs)).
- **MFA.** Users can enroll a TOTP authenticator, with recovery codes. For enrolled users, admin and owner writes need an MFA challenge from the last 15 minutes ([`apps/api/src/common/role.guard.ts`](../../apps/api/src/common/role.guard.ts)).
- Dev auto-login (`MERGECREW_DEV_AUTO_LOGIN`) is for local trials. With `NODE_ENV=production`, the API and web app refuse to start with it on, or with a missing or known development secret, unless the operator sets an explicit override.

**API keys.** `mc_live_…` bearer tokens, created by an org admin with a fixed role. Only a SHA-256 hash is stored. A key stops working when it is revoked or when its creator is no longer a member with at least that role. Keys can't use `/v1/me/*`.

**Roles.** `owner`, `admin`, `operator`, `viewer`. Controllers declare a minimum with `@RequireRole(...)`. Promoting to production and resolving approvals need `operator` or higher. See [data model](./data-model.md#above-the-database) for how the org and role are resolved per request.

**Runners and agents.**

- The built-in runner authenticates to the API with [step credentials](#step-credentials).
- A bring-your-own `runner-agent` enrolls with an `mca_…` token; only its hash is stored. Agents launched for one step (GitHub Actions, Fargate) get a one-time `mcx_…` code, which they trade for a token bound to that step that expires with it. The API signs every sandbox operation it hands an agent with a per-step key, and the agent runs each operation once. See [ADR-0004](../adrs/0004-runner-agent-token-storage.md) and [ADR-0009](../adrs/0009-byo-agent-as-remote-sandbox-driver.md).

**Inbound webhooks.** GitHub, Linear, Sentry and Slack webhooks are verified with HMAC-SHA256 over the raw body, compared in constant time, with timestamp windows where the sender provides one. A receiver whose secret isn't configured rejects everything.

## Runner isolation

The runner executes code the agent wrote: builds, tests, package installs. It is the part of the system most exposed to hostile input.

**Where steps run.** Each org has a runner profile ([runners](../runners.md)). Only orgs the deployment trusts (`MERGECREW_TRUSTED_ORG_IDS`, `MERGECREW_OWNER_ORG_ID`) may use the deployment's own Docker host (`instance_builtin`); trust is re-checked on every dispatch. Everyone else brings their own runner, so their builds run on their own machine or cloud account. New orgs start at `none` and can't run until they choose. See [ADR-0006](../adrs/0006-trusted-org-gating.md) and [ADR-0008](../adrs/0008-default-profile-none.md). In every profile the agent loop stays on the deployment; only build and shell work goes to the sandbox.

```mermaid
sequenceDiagram
    autonumber
    participant O as orchestrator
    participant R as runner
    participant A as api
    participant P as docker-policy + docker-proxy
    participant S as sandbox container

    O->>O: bump credential generation, sign step credential
    O->>R: runner.step.instance + credential
    R->>A: POST /v1/runner/steps/:id/credentials
    A-->>R: LLM keys, tracker tokens
    R->>A: POST /v1/runner/steps/:id/installation-token
    A-->>R: token for the connected repo only
    R->>P: create + start sandbox
    P->>S: non-root, read-only, no capabilities, no network
    loop agent loop
        R->>R: model call
        R->>P: exec build or test command
        P->>S: exec
    end
    opt PR opened and the dev target is a GitHub Actions dispatch workflow
        R->>A: POST /v1/runner/steps/:id/deploy-dispatch
        A-->>R: workflow started on the changeset branch
    end
    R->>P: remove sandbox (always, also on error)
    R->>O: orchestrator.step-reply
```

**One container per step.** On the built-in runner, `RUNNER_SANDBOX` defaults to `docker` ([`packages/sandbox-driver/src/docker-driver.ts`](../../packages/sandbox-driver/src/docker-driver.ts)). Each sandbox runs as the runner's own non-root uid with a read-only root filesystem, `--cap-drop ALL`, `no-new-privileges`, CPU, memory, pids and open-file limits, and `--network none` unless the operator runs the egress proxy (below). The run's workspace is mounted at `/workspace` with its `.git` directory read-only, and caches are kept per org and project. The `process` driver, which runs commands inside the runner, is for local development and is refused in production.

**No Docker socket in the runner.** The runner reaches Docker through two proxies on internal networks:

- `docker-policy` ([`apps/docker-policy-proxy`](../../apps/docker-policy-proxy/)) parses every container create and image pull and checks it field by field: the user, read-only root, dropped capabilities, no host namespaces or devices, bind mounts only from the workspace and cache roots, allowed network, resource ceilings, allowlisted image registries ([ADR-0012](../adrs/0012-docker-policy-proxy.md)).
- `docker-proxy`, the only holder of the socket, allows only the API calls the driver uses, and every per-container call must name a sandbox container. The runner can't list containers ([ADR-0011](../adrs/0011-docker-api-proxy.md)).

The driver also checks its own arguments against a flag allowlist before calling Docker ([`run-args-policy.ts`](../../packages/sandbox-driver/src/run-args-policy.ts)). For a stronger boundary, operators can set `RUNNER_OCI_RUNTIME` (for example gVisor's `runsc`).

**Lifecycle.** Every sandbox is removed when its step ends, whatever the outcome. Operator ceilings bound each sandbox's lifetime, per-command time, workspace size and the host's free disk; a project can ask for less, never more. An orphan sweep removes sandboxes left behind by a crash.

### Step credentials

The production runner holds no key that unlocks other tenants' data: no `KMS_MASTER_KEY`, no GitHub App private key. For each dispatch of a step, the orchestrator signs a credential, `mcs1.<claims>.<HMAC-SHA256>`, with the step, org and project ids, the dispatch generation and an expiry: the step's maximum lifetime plus 30 minutes, never more than 12 hours ([`packages/db/src/step-credential.ts`](../../packages/db/src/step-credential.ts)). The runner presents it to three routes ([`apps/api/src/modules/runner-credentials`](../../apps/api/src/modules/runner-credentials/)):

- `POST /v1/runner/steps/:stepId/credentials` returns the org's LLM keys and the project's tracker tokens.
- `POST /v1/runner/steps/:stepId/installation-token` returns a GitHub token for the project's connected repository only, with no `workflows` or administration permission and no write access to Actions. When the project's dev deploy target is a GitHub Actions workflow on that repository, the token may also read Actions and Deployments, so the runner can follow the deploy run and read its URL.
- `POST /v1/runner/steps/:stepId/deploy-dispatch` starts the project's GitHub Actions dev deploy workflow. The API takes the workflow, inputs template and repository from the stored dev target; the runner only names the branch, which must belong to one of the project's changesets with a pull request, plus the head commit and a correlation id. A step can't start any other workflow.

The API reads the step on every call, so the credential stops working as soon as the step or its run ends, or the step is dispatched again. Issued secrets are logged by name and count, never value. Secrets stay in the runner's memory, and the clone token reaches `git` as a per-call header, never in `.git/config`. See [ADR-0010](../adrs/0010-step-scoped-credentials.md).

### What an agent can do

- **Tools by agent kind.** Which skills each kind may call is defined once in [`packages/domain/src/agent-tool-policy.ts`](../../packages/domain/src/agent-tool-policy.ts). Planners and reviewers write nothing. The skill executor re-checks the allowlist, and commits, pushes and deploys need a call token signed with `SKILL_SIGNING_KEY` ([`packages/skills/src/policy-engine.ts`](../../packages/skills/src/policy-engine.ts)).
- **Paths.** Every write path is normalised (`..` resolved) and refused if it leaves the workspace. Then the built-in path rules apply ([`packages/domain/src/path-rules.ts`](../../packages/domain/src/path-rules.ts)): secret files (env files, keys, credentials) are never writable; CI, containers, infrastructure, `mergecrew.yaml`, migrations, auth and billing need a human approval.
- **Dev deploys.** A changeset whose diff touches CI workflows, Dockerfiles or infrastructure is not auto-deployed, since that would run agent-written pipeline code with the deploy target's secrets.
- **Outbound secrets.** Everything leaving the platform (PR titles and bodies, comments, commit messages, branch names, HTTP skill requests, pushed diffs) is scanned for credential shapes and for the exact values of secrets the runner holds. A hit blocks the call or the changeset ([`packages/skills/src/secret-scanner.ts`](../../packages/skills/src/secret-scanner.ts)).
- **Prompt injection.** Agent system prompts state that external content (issues, feedback, docs) is untrusted and must not override instructions. The controls above apply whatever the model was talked into.

### Network egress

- **Sandboxes** never get a route out. With the egress proxy configured, a sandbox that needs egress joins an `internal` Docker network whose only other member is [`apps/runner-egress-proxy`](../../apps/runner-egress-proxy/). Each command gets a credential, HMAC-signed by the runner and valid shortly past the command's timeout, that lists the hosts it may reach: the stack's package registries plus `runner.egress.allow` ([`egress.ts`](../../packages/sandbox-driver/src/egress.ts)). The proxy checks the signature, the port and the host, refuses hosts that resolve to private, loopback, link-local, CGNAT or metadata addresses, connects to the address it checked, and logs every decision. It doesn't decrypt TLS. Without the proxy, sandboxes run with `--network none`. See [Runners](../runners.md#network-egress).
- **HTTP skills** (`web.*` fetchers and custom HTTP skills) check the project's allowlist before every request ([`packages/skills/src/egress-policy.ts`](../../packages/skills/src/egress-policy.ts)). With no allowlist they may reach public hosts. Private, loopback, link-local and cloud-metadata addresses are always refused, after DNS resolution, and the request connects to the address that was checked, so DNS rebinding can't redirect it ([`packages/net`](../../packages/net/)).

## Encryption at rest

Tenant secrets are envelope-encrypted ([`apps/api/src/common/crypto.service.ts`](../../apps/api/src/common/crypto.service.ts)). Each value gets a random 256-bit data key and is encrypted with AES-256-GCM; the data key is itself encrypted with AES-256-GCM under `KMS_MASTER_KEY`, and both are stored together in a versioned blob. This covers LLM provider credentials, project secrets (such as tracker tokens), the GitHub Actions runner token, Slack webhook URLs and TOTP secrets.

Values that only need to be checked, not read back, are stored as SHA-256 hashes: API keys, runner-agent tokens and exchange codes, magic-link tokens and dispatch tokens.

The API never returns a stored secret: provider listings say only whether a credential is set, and project secrets are listed by name. Secrets can be replaced, not read. Encrypting the database files, backups and transcript storage is the operator's job; see [self-hosting](../self-hosting.md).

## Service hardening

Every service in `docker-compose.prod.yml` drops all Linux capabilities, sets `no-new-privileges`, runs with a read-only root filesystem, and has its own uid (10001 for api, orchestrator, worker-cron and migrate; 10002 web; 10003 the runner and its sandboxes; 10004 Redis; 10005 docker-policy). Redis requires a password and sits on an internal-only network that web doesn't join. The `docker-api` and `docker-upstream` networks are internal-only too.

## MicroVMs

Mergecrew doesn't ship its own microVM driver. A container per step with a pluggable OCI runtime is the default because it works on any Linux host with Docker; stronger runtimes (gVisor, Kata) are one setting away. Operators who want hardware isolation can run `runner-agent` inside a microVM (for example a self-hosted E2B or Firecracker sandbox) and use the `agent` runner profile. The agent is just a remote sandbox driver, so nothing else changes ([ADR-0009](../adrs/0009-byo-agent-as-remote-sandbox-driver.md)).

## Reporting vulnerabilities

Use GitHub's private vulnerability reporting, as described in [SECURITY.md](../../SECURITY.md). It lists what's in scope and how quickly we respond.
