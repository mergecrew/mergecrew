# Blast-radius limits

A single agent run that rewrites 200 files or touches a credentials file is almost never desirable. The blast-radius gate is the hard ceiling: it sits between the agent loop and `git push`, computes the diff against the project's default branch, and refuses to push any changeset that breaches the limits.

## What it enforces

Three knobs, all per-project:

| Setting | Default | Meaning |
|---|---|---|
| `maxFilesChanged` | 25 | Distinct paths the changeset is allowed to touch. |
| `maxLinesChanged` | 1000 | Sum of additions + deletions across the diff. Binary files count as 0 lines but still consume a file slot. |
| `deniedPaths` | the `secret` rules below | Picomatch globs; any changed path that matches blocks the changeset. |

The check runs in the runner, *after* the agent has committed locally but *before* the push step in `openPendingChangesetPrs`. The diff is computed with `git diff --numstat origin/<defaultBranch>...<branch>` against the local workspace — no remote round-trip needed.

## What happens on a hit

The changeset stays in the database with:

- `status = 'blocked'`
- `blockedReason` = structured JSON describing each cap that fired, including:
  - `filesChanged`, `linesChanged` — what we measured
  - `maxFilesChanged`, `maxLinesChanged` — the configured caps
  - `filesOverLimit`, `linesOverLimit` — booleans flagging which caps fired
  - `deniedHits` — list of `{ path, glob }` pairs, one per file that matched a deny pattern (capped at one glob per file)

The runner emits a `CHANGESET_FLAGGED` timeline event with `reason: 'blast_radius'`. The changeset detail page renders the breakdown verbatim — operators see exactly which limit caught the change and which files (if any) tripped the deny-list.

No `git push` runs. No PR is opened. No deploy fires. The agent's local workspace is discarded at the end of the step, so the diff itself is not retrievable after the fact.

## Tuning

### Single-service projects (typical)

The defaults are sane. Bump `maxLinesChanged` to ~2000 if your project has large lockfile updates that aren't worth a separate change.

### Monorepos

A single agent step that touches one workspace package can easily hit 50 files. Increase both caps:

- `maxFilesChanged`: 60–80
- `maxLinesChanged`: 3000–5000

Add per-app globs to the deny list rather than raising the file cap globally — e.g. deny `**/apps/billing/**` so the agent stays out of billing code unless an operator explicitly relaxes the policy.

### "Tests are human-only"

Add `**/test/**` or `**/__tests__/**` to `deniedPaths`. The agent can still run tests (read), it just can't modify them. Pair with a separate test-writing agent that runs out-of-loop.

### Common additions

```
**/Procfile          # Heroku-style process declarations
infra/**             # Terraform / Pulumi / etc. in your own layout
**/CHANGELOG.md      # Avoid agent-authored changelog edits
```

Database migrations are deliberately not in the default deny list: denying a path throws the agent's work away, and engineers need to ship migrations. They are reviewed instead (see below).

## Built-in path rules

One table, `PATH_RULES` in [`packages/domain/src/path-rules.ts`](../../packages/domain/src/path-rules.ts), is the source for every default list of risky paths. Each rule has a level:

| Level | What happens | Paths |
|---|---|---|
| `secret` | An agent can never write or commit it (hard block, not approvable), and it is in the default `deniedPaths`. | `.env*` except `.env.example` / `.sample` / `.template` / `.dist`; keys and certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `*.crt`, `*.cer`, `id_rsa` and other SSH keys); credential and secret files (data files under `secrets/`, `secrets.yml`, `credentials.json`, `*-secret.yaml` Kubernetes secrets, `.npmrc`, `.pypirc`, `.netrc`, `.pgpass`, `.git-credentials`, `.aws/credentials`, `.docker/config.json`); Terraform state (`*.tfstate*`, `.terraform/`) |
| `review` | A human approves an agent's write or commit before it goes through, and each hit adds to the [risk score](11-risk-score-gate.md) (default `sensitivePaths`). | CI (`.github/workflows/**`, `.github/actions/**`, `CODEOWNERS`, GitLab, CircleCI, Buildkite, Jenkins, Azure, Bitbucket, Travis, Drone, Woodpecker, AppVeyor, Cloud Build, CodeBuild); containers (`Dockerfile*`, compose files, `.devcontainer/`); IaC (`*.tf`, `*.tfvars`, `*.hcl`, Pulumi); Mergecrew's own repo config (`mergecrew.yaml` / `.yml`, `.mergecrew.yaml`, `.mergecrew/`); database migrations (`migrations/`, `db/migrate/`, `db/migration/`, `alembic/`); `auth/`, `sessions/`, `passwords/`, `billing/`, `payments/`, `invoice/` |
| `risk` | Only adds to the risk score. | Lockfiles (npm, pnpm, Yarn, Bun, Bundler, Poetry, Pipenv, uv, Cargo, Go, Composer); `config/`; `*.sql` |

Source files that merely mention these words (`src/migration-helper.ts`, `src/secrets/vault.ts`, `src/credentials.ts`) are not matched. A changeset that touches CI, container, IaC or Mergecrew repo-config paths is also never auto-deployed, and one that touches `mergecrew.yaml` is never auto-promoted, whatever its risk score.

The `secret` and `review` rules always apply at tool time, whatever the project settings. The two stored lists (`deniedPaths`, `sensitivePaths`) start from the table for new projects and can be edited per project; projects created earlier keep the lists they have. The lifecycle's `human_gates.sensitive_path_patterns` adds project-specific approval paths on top and is empty by default.

## Interaction with other guardrails

- **Dry-run mode** (#284) short-circuits before the blast-radius check — a dry-run changeset doesn't push regardless of size, so the cap never fires for it.
- **Monthly spend cap** (#282) fires earlier (at agent-step entry), so a cap-hit run never produces a changeset at all.
- **Risk-score gate** (#286, upcoming) fires *after* this gate: blast-radius is binary (allow/reject), risk-score routes mid-risk changesets to a human approval queue rather than rejecting them.

## Diagnosing a false block

If a legitimate changeset gets blocked:

1. Open the changeset detail page — read the breakdown. Which limit fired?
2. If it's a deny-glob hit, look at the path that matched. Is the glob too broad?
3. If it's the line/file cap, decide whether to (a) raise the cap or (b) ask the agent (via `mergecrew.yaml`) to split work into multiple smaller changesets.
4. Tune under Settings → Guardrails → Blast-radius limits. The next run picks up the new values immediately.

## Related

- [Dry-run mode](09-dry-run.md) — evaluate the agent loop without remote effects.
- [Monthly LLM spend cap](08-monthly-spend-cap.md) — the cost-side guardrail that fires before blast-radius.
- [Auto-promote rules](../00-product/auto-promote.md) — uses similar glob syntax for the opposite purpose (allowing changesets to skip manual review).
