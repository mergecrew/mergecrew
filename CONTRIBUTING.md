# Contributing to Mergecrew

Thank you for considering a contribution. Mergecrew is alpha; APIs and the database schema are not yet stable. Treat the codebase accordingly.

## Before you start

- Read the project [README](README.md) and the [docs](docs/README.md), especially [Development](docs/development.md) and [Architecture](docs/internals/architecture.md). The docs describe the system as it is — if your change requires a doc update, plan to include it in the PR.
- Adding a custom skill / integration? Start at [Architecture § Skill SDK](docs/internals/architecture.md#skill-sdk) — it covers both extension paths (HTTP-backed in `mergecrew.yaml` and TypeScript stock skills) with a step-by-step walkthrough.
- Check the [issue tracker](https://github.com/mergecrew/mergecrew/issues) and the [project board](https://github.com/orgs/mergecrew/projects). The roadmap items are pre-filed; pick one labeled `roadmap` if you want a substantial first contribution, or one labeled `good first issue` for a smaller starter.
- For non-trivial design changes (anything that touches the agent runtime, multi-tenancy, deploy adapters, or the human approval gate), open a [Discussion](https://github.com/mergecrew/mergecrew/discussions) first so we can align before code is written.

## Local setup

The full local-dev path is documented in [Development](docs/development.md). Short version:

```bash
git clone git@github.com:mergecrew/mergecrew.git
cd mergecrew
cp .env.example .env    # then set MERGECREW_DEV_AUTO_LOGIN=true for local dev
pnpm install
pnpm compose:up         # Postgres + Redis via Docker
pnpm db:migrate
pnpm db:seed
pnpm dev                # all services in watch mode
```

You don't need any paid LLM API keys to run locally — a local Ollama model works at no cost. See [Development](docs/development.md#add-a-model).

## Submitting a change

1. Fork the repo and create a feature branch from `main`.
2. Make focused commits. Conventional-Commits-style prefixes are appreciated but not required (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`).
3. Run the local checks before opening a PR:
   ```bash
   pnpm typecheck
   pnpm build
   pnpm test --if-present
   pnpm lint             # ESLint; errors fail CI, warnings don't
   pnpm format:changed   # Prettier on the lines your branch changes
   ```
4. Open a PR against `main`. Use the [PR template](.github/PULL_REQUEST_TEMPLATE.md). Reference the issue you're closing with `Closes #N` in the body.
5. CI runs the same checks plus a Postgres + Redis integration setup. PRs must pass CI before review. Locally, suites that need Postgres or Redis are reported as skipped unless `DATABASE_URL` / `REDIS_URL` are set.

## What gets accepted

- Bug fixes with a regression test or a clear repro path.
- Documentation fixes — typos, broken links, claims that don't match the code.
- Small features that fit the existing architecture and don't require schema migrations beyond what's needed.
- Larger features that have an open issue with a maintainer's `+1` or that came out of a Discussion.

## What needs more discussion

- Changes to the agent runtime contracts (`packages/agent-runtime`, `packages/skills`).
- Changes to multi-tenancy isolation (`packages/db` `withTenant`/`withSystem`, RLS policies, `TenantInterceptor`).
- Changes that soften the production-promote human gate. This is a [non-configurable product invariant](docs/concepts.md#the-digest-and-the-human-gate).
- New deploy adapters or VCS adapters — open an issue with the proposed interface fit first.
- Schema migrations that drop columns or change semantics on existing rows.

## Coding standards

- TypeScript strict mode is on. Don't disable it locally.
- One package per concern; cross-package code goes through the package's `index.ts`.
- Tenant-scoped queries MUST use `withTenant` — never raw Prisma. The runtime relies on RLS policies that depend on `app.org_id` being set, which `withTenant` does for you.
- Don't introduce a new runtime dependency without a comment explaining why a built-in or already-present library doesn't fit.
- Match the existing logging shape (`pino`, with `service` and `requestId` keys where applicable).

## Lint and formatting

- `pnpm lint` runs ESLint 10 over the whole monorepo from the root flat config (`eslint.config.mjs`). The web app adds the React Hooks and Next.js rules. CI fails on any error. Warnings are the backlog: a few rules that mostly flag style in older code (and the React Compiler checks from `eslint-plugin-react-hooks`) are set to `warn`, so turning on lint in CI didn't need a repo-wide rewrite. Don't add new warnings, and promote a rule back to `error` once its warnings are gone.
- Prettier (`.prettierrc`, `.prettierignore`) is enforced on **changed lines only**. Most of the repo predates the config, so CI runs `scripts/check-format-changed.mjs` on pull requests. It fails if Prettier would change a line the PR adds or modifies, and new files must be fully formatted. Run `pnpm format:changed` to check against `origin/main`, and `pnpm format:changed --write` to fix only those lines. `pnpm format:check` shows the state of the whole repo.
- Don't run `pnpm format` (a full `prettier --write .`) in a feature branch. It touches hundreds of files and conflicts with every open branch.

### Full reformat (one coordinated step, later)

Do this once, when few branches are open, as its own PR:

1. Announce a short merge freeze, and land or rebase the open PRs first.
2. From the latest `main`, run `pnpm format` and commit **only** the formatting changes, as one commit, for example `style: apply prettier to the whole repo`. Check that `pnpm typecheck`, `pnpm lint` and `pnpm test` still pass.
3. In a second commit, add that commit's full SHA to `.git-blame-ignore-revs`, so `git blame` and GitHub's blame view skip it. Locally, run `git config blame.ignoreRevsFile .git-blame-ignore-revs`.
4. In the same PR, switch the CI step from `scripts/check-format-changed.mjs` to `pnpm format:check`.
5. Merge with a merge commit or rebase-merge, not squash, so the SHA in `.git-blame-ignore-revs` stays valid.
6. For branches still open afterwards: before rebasing, run `pnpm exec prettier --write` on the files the branch changes and commit that. Then rebase onto the new `main`. Most formatting conflicts then disappear, and the ones left are real changes.

## Full-loop e2e test (#191)

`apps/e2e-loop` is the runnable counterpart to the unit-test suite — it spawns a real `DailyRun` against a deployed environment, polls until terminal, and asserts on workflow + step counts. The CI workflow at `.github/workflows/e2e-loop.yml` runs it daily on a schedule. On the upstream repository it fails with an error naming the missing secrets when they aren't configured, so an unconfigured loop never reports success; on forks the job is skipped.

To enable it on a fork or staging org, set these repo / org secrets:

| Secret                       | Purpose                                                                  |
| ---------------------------- | ------------------------------------------------------------------------ |
| `MERGECREW_E2E_API_URL`      | Base URL of the deployed API (e.g. `https://api.staging.mergecrew.dev`). |
| `MERGECREW_E2E_API_KEY`      | `mc_live_…` operator-role API key.                                       |
| `MERGECREW_E2E_ORG_SLUG`     | Target organization slug.                                                |
| `MERGECREW_E2E_PROJECT_SLUG` | Target project slug.                                                     |

The deployed runner must run with `MERGECREW_AGENT_STUB=1` so the agent loop returns a deterministic completed step instead of calling an LLM. The stub lives at `packages/agent-runtime/src/loop.ts`.

To run locally against your own dev stack:

```bash
MERGECREW_API_URL=http://localhost:3001 \
MERGECREW_API_KEY=mc_live_... \
MERGECREW_ORG_SLUG=acme \
MERGECREW_PROJECT_SLUG=demo \
  pnpm --filter @mergecrew/e2e-loop e2e
```

## Reporting bugs

Use the [Bug report](https://github.com/mergecrew/mergecrew/issues/new?template=bug_report.md) template. Include:
- Mergecrew commit SHA (`git rev-parse HEAD`)
- Node version, pnpm version, OS
- Steps to reproduce and what you expected vs. what happened
- Relevant logs from `.logs/` or pnpm dev output

## Security disclosures

See [SECURITY.md](SECURITY.md). Please do not file public issues for security-relevant findings.

## License

By contributing you agree your contribution will be licensed under the project's [Apache 2.0 License](LICENSE).
