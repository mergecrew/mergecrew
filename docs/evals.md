# Evals

Evals check whether a model still solves a fixed set of small coding tasks the way you expect. This page covers what they measure, how to run them, how to read the results and how to compare two LLM profiles.

## What do evals measure?

Each **fixture** is a tiny sample project with a task and what a good answer looks like. An eval run makes one model call per fixture. What it asks for, and how the answer is scored, depends on the fixture:

- **Diff fixtures** (end-to-end and coder fixtures) send the task, a listing of the project's files and the files the answer must touch; coder fixtures also send a ready-made plan. The model answers with a single diff. It passes when the diff touches every file in `expected.diff` and no other files, and shares at least half of the expected added lines in each file. Fixtures can allow renamed local variables and whitespace-only differences.
- **Planner fixtures** send the task and the project's files with the planner's prompt. The answer passes when its plan lists every `expectedFiles` entry under "Files to touch" and none under "Files NOT to touch".
- **Reviewer fixtures** send a plan and a diff with the reviewer's prompt. The answer passes when its verdict (`approve` or `request_changes`) matches the fixture's `expectedVerdict`.

Plans and verdicts are read with the same parsers the runner uses on real planner and reviewer steps.

The bar is loose on purpose. Evals catch the moment a model change, a new provider or a cheaper model quietly gets worse. Watch how the pass rate moves over time; don't treat it as a score of how good a model is. Each case is one model call: evals don't run the full agent loop, tools or your lifecycle. To see how agents behave on your own repo, use a [dry run](guardrails.md#dry-run).

## How do I run them?

**Every night.** Turn on Org settings → Nightly evals (admins only; off by default). The scheduler then runs every fixture about once a day against the org's default LLM profile, the same profile runs use (see [how Mergecrew picks a model](llm-providers.md#how-does-mergecrew-pick-a-model)), with the first model in that profile's preference order.

**By hand.** From a checkout of the repo, with the same `DATABASE_URL` and `KMS_MASTER_KEY` as your Mergecrew services:

```sh
pnpm --filter @mergecrew/eval-runner run run --org <org-slug>
pnpm --filter @mergecrew/eval-runner run run --org <org-slug> --profile <llm-profile-id>
pnpm --filter @mergecrew/eval-runner run run --org <org-slug> --fixtures node-express-small,docs-only
```

Without `--profile`, a run by hand uses the default profile too.

Each run makes one model call per fixture. Its cost appears on the Evals page, and each call is recorded with the org's other model calls, so eval spend counts toward the [monthly spend limit](guardrails.md#monthly-spend-limit) and the org's cost totals (not any project's). Once the limit is reached, the remaining fixtures aren't sent and end as errors.

## How do I read the results?

Open **Evals** in the org sidebar. The page shows:

- the pass rate over the last 7 days, the number of runs and cases, and what they cost
- a bar per run for the last 7 days: green at 95% or more, amber from 80%, red below 80%
- recent runs, with where each came from (`cli`, `cron` or `ab`), pass, fail and error counts, cost and time

The org overview also shows the latest run's pass rate.

Click a run to see each fixture. A failed case says what didn't match (a missing file, an extra file, too little overlap in a file, a file the plan left out, or the wrong verdict) and shows the model's answer.

A case marked **error** didn't get scored at all: the provider call failed, or the monthly spend limit was reached.

When the pass rate drops, check the failing cases before assuming the model got worse. Look for a renamed variable, a reformat, or the fix landing in a different but reasonable file. If the answer really is wrong, look at what changed between the last good run and the first bad one: a model version, the profile's model order or a provider.

The daily digest email flags an **eval regression** when today's pass rate is more than 10% below the median of the last 7 days, once there are at least 5 earlier runs ([Anomaly digest](guardrails.md#anomaly-digest)).

## A/B compare

An A/B compare runs the same fixtures against two LLM profiles and puts the results side by side. Use it before you switch providers, or to check whether a cheaper model holds up.

```sh
pnpm --filter @mergecrew/eval-runner run run --org <org-slug> --ab <profile-a-id>,<profile-b-id>
```

The command prints the comparison's id. Open `/orgs/<org-slug>/evals/compare/<id>` to see each profile's pass rate, cost and time, with the difference, plus a fixture-by-fixture table. Each profile's run also shows up in the recent-runs list, marked `ab`.

A compare costs about twice a normal run. If profile B matches A's pass rate for much less money, that's worth acting on.

## How do I add a fixture?

Create a folder under `packages/eval-fixtures/fixtures/<id>/` with:

- `manifest.yaml`: `id` (same as the folder), `description`, `intent` (the task), `language`, `runtime`, `expectedFiles`, and `tolerances` (`ignoreLocalRenames`, `ignoreWhitespaceOnly`)
- `expected.diff`: the unified diff a good answer produces
- the sample project's files

Then check that it loads, and run it alone:

```sh
pnpm --filter @mergecrew/eval-fixtures test
pnpm --filter @mergecrew/eval-runner run run --org <org-slug> --fixtures <id>
```

Keep the task narrow, so a correct answer has only one reasonable shape. Leave out anything random, like timestamps or IDs. A fixture is not the place for style preferences or for checks a unit test can do. Let a new fixture pass a couple of nightly runs before you trust its baseline.
