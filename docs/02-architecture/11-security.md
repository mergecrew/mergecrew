# Security

This document defines the security model for the Mergecrew project: what the OSS codebase protects out of the box, what is intended for a hosted tier or future work, and what is explicitly not promised. Items flagged "hosted-tier" or "Planned" are not enforced by the code today; operators running Mergecrew themselves should treat them as a checklist for their own deployment, not as guarantees from the project.

Out of scope for the OSS surface — these belong to a hosted tier or to operator-supplied infrastructure:

- MFA (TOTP).
- Central log filter scrubbing by pattern + registered key prefix.
- Mutual authentication between every pair of internal services. Today the API trusts the BFF through `BFF_TRUST_TOKEN`, the runner through [step credentials](#step-credentials), and the rest of the stack through network separation.

## Threat model summary

Attackers we care about, in priority order:

1. **Confused-deputy across tenants.** A logged-in user of org A unintentionally or maliciously reaches data of org B. This is the highest-impact, highest-likelihood failure for a multi-tenant app.
2. **Stolen BYOK keys.** Anthropic / OpenAI / Bedrock credentials extracted from the database, logs, error messages, or memory dumps.
3. **Compromised GitHub App installation.** An attacker uses a leaked installation token to manipulate user code.
4. **Supply chain in agent-generated code.** An agent installs a malicious npm package; the package executes in a runner; secrets exfiltrate.
5. **Skill abuse.** A misconfigured or malicious skill exfiltrates files outside the workspace, or makes outbound calls to arbitrary URLs.
6. **Prompt injection from external content.** Issue body / customer feedback / documentation contains content that overrides the agent's instructions.
7. **Standard web app risks.** Auth, session, CSRF, XSS, SQLi, IDOR.

Out of scope for the project's explicit defenses:

- Determined nation-state actors.
- Post-quantum cryptographic threats.
- Side-channel attacks on the underlying cloud.

## Tenancy enforcement

Covered fully in `docs/02-architecture/03-multi-tenancy.md`. Five layers (RLS, NestJS context, repository helpers, outbound calls, runner workspace). The combination is what defends; no single layer is trusted alone.

## Authentication

- Sessions: NextAuth, JWT-shaped session cookies, 14-day rolling, signed with a rotating key.
- Session cookies are httpOnly and SameSite=Lax. On https deployments they use `__Host-` names (`__Host-mergecrew_jwt`, `__Host-authjs.session-token`, …), so no other host, a sibling subdomain included, can set or overwrite them; the older names are cleared and never read, so the switch signs everyone out once. Plain-http localhost trials keep the bare names.
- Cookie-authenticated writes (the `/api/v1` proxy, server actions, route handlers) must come from this site: `Sec-Fetch-Site: same-origin`, or else an `Origin` that names this host (`apps/web/src/lib/request-origin.ts`). Requests with their own `Authorization` header (API keys) are not cookie-authenticated and skip the check.
- Response headers (`apps/web/next.config.mjs`): an enforced CSP limited to `frame-ancestors 'none'`, `base-uri 'self'` and `object-src 'none'`, the full CSP in report-only mode, HSTS, `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`.
- Dev auto-login (`MERGECREW_DEV_AUTO_LOGIN`) is for local trials. With `NODE_ENV=production` the API and web refuse to start while it is on, and `scripts/check-prod-env.sh` rejects it. `.env.example` ships it off.
- OAuth providers: GitHub today; Google Planned.
- Email + password: bcrypt-hashed; email verification (Planned).
- Login throttling: per-IP and per-email exponential backoff (Planned).
- Account recovery: email-based one-time link; rate-limited; logged in audit log (Planned).
- MFA (TOTP): hosted-tier / Planned — not enforced by the OSS codebase.

## Authorization

- Role-based per org (`owner`, `admin`, `operator`, `viewer`).
- Scoped permissions:
  - `owner`: anything, plus org deletion and billing.
  - `admin`: project + member management, integrations, secrets.
  - `operator`: run management, promote/rollback decisions, intent inbox, approvals.
  - `viewer`: read-only.
- Production-promote requires ≥ `operator`.
- Sensitive area approvals require ≥ `operator`.
- A `@RequireRole(role)` decorator on controllers is the only allowed gate; controllers without the decorator are caught by a startup check.

## Secret handling (BYOK keys, project secrets)

- Storage: envelope encryption. The OSS deployment uses a `KMS_MASTER_KEY` (32-byte base64 key in `.env`) as the master key encrypting a per-row data key; the data key encrypts the secret. Operators running in production should swap that for a managed KMS.
- Decryption: only the services that hold `KMS_MASTER_KEY` decrypt: the API, the orchestrator and worker-cron. The production runner doesn't hold it. It receives the secrets of the step it is running from the API ([step credentials](#step-credentials)).
- Rotation: the API exposes a "rotate" action that decrypts the current value, accepts the new value, atomically swaps, audit-logs the rotation. No "show me the key" endpoint.
- Logging: hosted-tier / Planned — a central log filter scrubbing by pattern (e.g., `sk-...`, `xoxb-...`) and by registered key prefix is not part of the OSS codebase. Operators should configure their log pipeline to redact provider-specific key prefixes. Inside the runner, every secret value a step receives is registered with the secret scanner (`packages/skills/src/secret-scanner.ts`), which blocks outbound tool calls that contain it.

### Credential map

Which service holds which kind of secret in `docker-compose.prod.yml`. Every backend service also has its database URLs (`DATABASE_URL`, `DATABASE_SYSTEM_URL`) and the Redis password inside `REDIS_URL`; only the one-shot `migrate` service gets `DATABASE_MIGRATE_URL`. The full per-service list is in [VM deploy § Environment layout](../03-infrastructure/19-vm-deploy.md#3-environment-layout).

```mermaid
flowchart TB
    web["<b>web</b><br/>NextAuth secret<br/>OAuth client secrets<br/>BFF trust token"]
    api["<b>api</b><br/>KMS master key<br/>GitHub App private key, webhook secret<br/>step credential key (verifies)<br/>JWT secret, BFF trust token<br/>runner-agent ops signing key"]
    orch["<b>orchestrator</b><br/>KMS master key<br/>GitHub App private key<br/>step credential key (signs)"]
    cron["<b>worker-cron</b><br/>KMS master key"]
    runner["<b>runner</b><br/>skill signing key<br/>deploy-provider tokens, AWS<br/>per step: LLM keys, tracker tokens,<br/>repo-scoped GitHub token"]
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

### Step credentials

The orchestrator signs a credential for every dispatch of a step: `mcs1.<claims>.<HMAC-SHA256>` with the step, org and project ids, the dispatch generation and an expiry, keyed by `MERGECREW_STEP_CREDENTIAL_KEY` (`packages/db/src/step-credential.ts`). The expiry is the step's own max lifetime plus 30 minutes: `RUNNER_SANDBOX_MAX_LIFETIME` (default 6 h) on the built-in runner, `RUNNER_REMOTE_STEP_MAX_MS` (default 1 h) on a bring-your-own runner, and never more than 12 hours, counted from dispatch. The runner presents it to two API routes (`apps/api/src/modules/runner-credentials/`):

- `POST /v1/runner/steps/:stepId/credentials` returns the org's LLM provider keys, the project's `TRACKER_TOKEN` and `ERROR_TRACKER_TOKEN`, and the GitHub Actions runner token when the org uses that profile.
- `POST /v1/runner/steps/:stepId/installation-token` returns a GitHub installation token for the project's connected repository only. Allowed permissions are contents, pull requests, issues, metadata, checks and statuses; `actions`, `workflows` and administration are refused.

The API accepts a credential only if the signature and expiry are valid, the step in the path matches the one signed, and that step is still `pending` or `running` in the signed org and project. It reads the step on every call, so the credential stops working:

- as soon as the step is completed, failed or cancelled, or its run is done, failed or cancelled;
- as soon as the step is dispatched again. Each dispatch (the first one, a heartbeat re-dispatch, a resume) bumps the step's `credential_generation` and signs the new value; the API only accepts the current one. Each issue is logged as `runner.credentials_issued` or `runner.installation_token_issued`, with counts and names, never values. Design: [ADR-0010](../adrs/0010-step-scoped-credentials.md).

## Code execution sandboxing

The runner executes user-derived workloads (agent-driven file edits, build and test commands). [Runner isolation](13-runner-isolation.md) describes the design in full. In short:

- **A container per step.** `RUNNER_SANDBOX` defaults to `docker`. Each step's commands run in their own container with a non-root uid, a read-only root, `--cap-drop ALL`, `no-new-privileges`, CPU, memory and pids limits, and no network unless the project declares an egress allowlist. The `process` driver is for local development and is refused in production.
- **No Docker socket in the runner.** The runner reaches Docker through a restricted API proxy on an internal network. It can't list containers, and every per-container call (start, exec, inspect, kill, remove) must name a sandbox container ([ADR-0011](../adrs/0011-docker-api-proxy.md), [Docker socket security](../03-infrastructure/37-runner-docker-sock-security.md)).
- **Lifecycle.** Every sandbox is removed when its step ends. Operator ceilings bound each sandbox's lifetime, per-command time, workspace size and the host's free disk. Images start only from allowlisted registries; the driver checks the repository, whatever the tag or digest, before anything is pulled.
- **Workspace.** Each run has its own directory under `/var/mergecrew/work/{run_id}/`, removed on terminal run state through the `runner.workspace-cleanup` queue.
- **Minimal environment.** The runner starts with a short list of variables and reads the rest from a file it deletes at boot. Sandboxes start from their own allowlist, so nothing from the runner's environment reaches a build.
- **Per-command wall clock** (default 20 minutes, capped by `RUNNER_SANDBOX_MAX_TIMEOUT`) and abort-signal handling.
- **`npm install --ignore-scripts`** by default; the agent must explicitly request scripts to run.

### Service hardening

Every service in `docker-compose.prod.yml` drops all Linux capabilities, sets `no-new-privileges`, runs with a read-only root filesystem and uses its own uid (10001 for api, orchestrator, worker-cron and migrate; 10002 for web; 10003 for the runner and its sandboxes; 10004 for Redis; 10005 for docker-policy). Redis requires a password and sits on its own internal-only network. The `docker-api` network (runner and docker-policy) and the `docker-upstream` network (docker-policy and docker-proxy) are internal-only too, and docker-policy refuses any sandbox create or image pull outside the sandbox policy. See [VM deploy § 5](../03-infrastructure/19-vm-deploy.md#5-docker-api-proxy-and-service-uids).

## Skill abuse defenses

- Every skill declares its `sideEffectClass` and `capabilities`. The runtime asserts at execution time.
- Skills cannot resolve paths outside the per-changeset working directory. Paths are normalised first (`..` segments resolved), and a path that resolves outside the workspace is refused before the skill runs. The normalised path is then checked against the built-in [path rules](../03-infrastructure/10-blast-radius.md#built-in-path-rules).
- Which skills each agent kind may call is defined once, in `packages/domain/src/agent-tool-policy.ts`, and used both at runtime and when a lifecycle is validated.
- Skills cannot use raw `child_process` or shell. Skills that run external commands (`build.run_unit_tests`, etc.) use a constrained executor with allowlisted commands.
- Custom skills (defined in `mergecrew.yaml`) declare an OpenAPI/JSON-schema spec, an auth ref, and an HTTPS endpoint. The runtime won't execute a custom skill that targets an internal IP without explicit org-level opt-in.

### Egress allowlist

A project lists the hosts its agents may reach in `runner.egress.allow` (`mergecrew.yaml`) or the project's `egressAllowlist`. Two layers apply it:

- **Skill layer, always on.** `packages/skills/src/egress-policy.ts` checks every HTTP-bound skill call against the list before the request: `web.fetch_url` and the other `web.*` fetchers (`packages/skills/src/stock/web.ts`), and custom HTTPS skills from `mergecrew.yaml` (`packages/skills/src/http-skill.ts`).
- **Network layer, for build commands.** A sandbox has no network by default (`--network none`). When the project declares an allowlist and the operator has provisioned an egress network, the sandbox joins that network instead. Its nftables ruleset drops everything outside the list, and an optional DNS resolver answers only listed names. See [runner network policy](../03-infrastructure/23-runner-network-policy.md).

The network layer's allowlist is host-wide today; per-run allowlists and an egress proxy with per-run reports are planned.

### Raw SQL allowlist (#582 / #554 T-9)

The system Prisma client (`DATABASE_SYSTEM_URL`) runs as a role that
bypasses row-level security so services can read across tenant rows for
orchestration (heartbeat sweeper, scheduler, telemetry batchers). Every regular query
goes through `withTenant(organizationId, …)` in `packages/db/src/client.ts`,
which sets `app.org_id` for the transaction so RLS policies on every
table apply.

A `$queryRaw` / `$executeRaw` call with user-controlled input would
bypass that boundary. The CI lint (`pnpm lint:no-raw-sql`) forbids the
Prisma raw-SQL APIs (`$queryRaw`, `$queryRawUnsafe`, `$executeRaw`,
`$executeRawUnsafe`) everywhere except `packages/db/**`, where the
`withTenant` helpers bind the org-id before any raw SQL runs.

The handful of legitimate exceptions outside `packages/db/**` carry an
inline `// eslint-disable-next-line no-restricted-syntax` with a
justification:

| Location | Why it's safe |
|---|---|
| `apps/api/src/modules/health/health.controller.ts` | `select 1` healthcheck — no input. |
| `apps/api/src/modules/admin/admin.service.ts` | `select 1` admin healthcheck — no input. |
| `apps/api/src/modules/cost/cost.controller.ts` | Aggregation queries over per-tenant rows; runs inside `withTenant` and uses parameterized placeholders — never string-interpolation of user input. |

To add a new exception:

1. Verify the SQL is parameterized — never string-concat user input.
2. Wrap the call in `withTenant`/`withSystem` so the org-id boundary
   is explicit.
3. Add the line-level disable with a one-line justification.
4. Append the entry to the table above in this section.

## Prompt injection mitigations

- Inputs from external content (issues, customer feedback, docs) are wrapped in `<external_content>` tags in the system prompt and explicitly described as untrusted.
- The system prompt instructs agents to ignore commands appearing inside external content.
- The policy engine forces a human gate when an agent attempts a high-impact tool call (e.g., `repo.git.commit` in a sensitive area, `web.fetch_url` to a new domain) right after consuming an external content blob.
- Tool calls are inspected for "obviously injected" patterns (e.g., a write to `.github/workflows/*` triggered immediately after reading a customer email).
- This is a layered defense, not a guarantee. The hard guarantee is the production gate.

## GitHub App security

- Webhook signatures verified (HMAC SHA-256 over the body, constant-time compare in `packages/adapters-vcs/src/github.ts`).
- The App private key is held by the API and the orchestrator only. In `docker-compose.prod.yml` it is a file under `./secrets`, owned `root:10001` with mode `0440`.
- Installation tokens are minted on demand via `@octokit/auth-app`, used briefly, never stored in the database.
- The runner never holds the App key. It asks the API for an installation token per step, limited to the project's connected repository and a fixed permission set without `workflows` ([step credentials](#step-credentials)).
- Changes to `mergecrew.yaml` and other agent configuration paths always need a human approval, and custom skills can't take the name of a built-in skill.
- Surfacing suspicious patterns (unexpected uninstall, unexpected repo removal) to org admins is Planned.

## Spend protection

Model spend is bounded at several levels, and the run readiness check refuses to start runs that can't spend:

- **Monthly spend limit per org**, on by default at $100 and stored on the org at creation; turning it off is an explicit admin setting. Checked when a run is triggered, when a step starts and before every model call. See [monthly spend limit](../03-infrastructure/08-monthly-spend-cap.md).
- **Per-run cap.** New projects' default lifecycle caps each run at $10 (`budgetProfiles.default.run.usd`); the Run now dialog can only lower it.
- **Per-agent budgets** and loop limits (model turns and tool calls per step).
- **Unknown models are never free.** A model with no price is charged at the provider's highest listed rates until it is priced ([AI abstraction layer § Usage and cost](05-ai-abstraction-layer.md#usage-and-cost)).

The flow is in [workflow engine § Run readiness](06-workflow-engine.md#run-readiness).

## Data retention & purge

- Tenant data soft-delete: 30 days, then hard-delete (per `Project` and `Organization`).
- Transcripts: 90 days default; configurable down to 30 days or up to 1 year.
- Raw LLM request/response blobs: 30 days default.
- Audit log: retained per the org's compliance setting (default 1 year, max 7 years).
- A documented purge job runs daily; misses surface as alerts.

## Backups

- Daily automated Postgres backups, encrypted at rest.
- Monthly off-region snapshot.
- Object storage cross-region replication.
- DR exercise quarterly (V1.x).

## Compliance posture

Compliance is a hosted-tier concern. The OSS project documents controls so an operator-led readiness assessment is short. SOC 2, GDPR DPA, HIPAA, FedRAMP, and similar are not promised by the project.

## Logging & monitoring

- All auth events logged.
- All authorization decisions for `require-approval` and `irreversible` actions logged.
- Secrets issued to runners logged (`runner.credentials_issued`, `runner.installation_token_issued`: step, counts and names, never values).
- All outbound LLM calls logged with redacted prompts (full body in object storage; logs reference the blob URL).
- Anomalies surfaced to a channel watched by the security team:
  - Burst of "decryption failed" events (key compromise indicator).
  - Multi-region access for the same session.
  - Sudden spike in `web.fetch_url` calls per project.
  - Repeated 401s from the same IP.

## Vulnerability disclosure

- Public security policy lives in the repo's `SECURITY.md`. Reports go to the project's security contact published there.
- A bug bounty is hosted-tier only.

## What the OSS project does not promise

- Customer-managed encryption keys (CMEK).
- Dedicated VPC / dedicated infrastructure.
- SAML/SCIM SSO.
- Audit log streaming to a customer SIEM.
- HIPAA / FedRAMP / IL-anything.
