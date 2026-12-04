# Monthly spend limit

The monthly spend limit is the ceiling on what Mergecrew may spend on LLM calls for an organization in a calendar month. It is **on by default at $100 per month**: no organization or project can spend without limit unless an admin deliberately raises the limit or turns it off.

## The setting

- One limit per org, across all its projects and LLM providers.
- `organizations.monthly_spend_cap_usd`: the stored limit. A new org is created with `100.00` stored, so Settings shows the limit from day one; that stored value is still **the default**, not a limit an admin chose. `NULL` also means the default ($100), never unlimited.
- `organizations.monthly_spend_cap_set_at`: set when an admin sets the org's own limit. Null = the org uses the default, whatever is stored. Resetting to the default clears it (and stores `100.00` again, like a new org).
- `organizations.monthly_spend_cap_disabled_at`: set when an admin turns the limit off. Non-null = no monthly limit. The org's own limit is kept, so turning it back on restores it.
- The default is `DEFAULT_MONTHLY_SPEND_LIMIT_USD` in `packages/db/src/org-spend-limit.ts`.

| `monthly_spend_cap_disabled_at` | `monthly_spend_cap_set_at` | Limit in force                       | `limitSource` |
| ------------------------------- | -------------------------- | ------------------------------------ | ------------- |
| set                             | anything                   | none (turned off)                    | `off`         |
| null                            | set                        | `monthly_spend_cap_usd` (0 included) | `custom`      |
| null                            | null                       | $100 (default), whatever is stored   | `default`     |

## What counts

Month-to-date spend is:

```
Σ llm_invocations.usd_estimate
  where organization_id = <org>
    and occurred_at >= 00:00 UTC on the 1st of the current month
```

There is one `llm_invocations` row per model call, written after the call. Its `usd_estimate` prices every token once, at its own rate: uncached input, cache reads (about 0.1x input on Anthropic), cache writes (1.25x) and output, plus server-side web search fees. A conversation re-sent each turn and read back from the prompt cache is billed at the cache-read rate on that turn, not counted again at full price. This is the same figure the runs list, the run cost panel, the Costs page and the per-run cap use.

The month is the calendar month in UTC. It resets at 00:00 UTC on the 1st, whatever the org's timezone.

The limit is **reached** when month-to-date spend >= the limit.

## What happens when it's reached

- **New runs don't start.** "Run now" is refused with: *This organization reached its monthly spend limit ($X spent of $Y this month). New runs won't start until the limit resets on <date> (UTC) or an admin raises or turns off the limit in Settings.* The Run now dialog shows the same message. This is part of the shared run readiness check (`spend_limit_reached`, area `spend`, org scope), so Run now answers 409 `RUN_NOT_READY` with it, and the project status, the sidebar and the org dashboard's Status tile show it with a link to the limit in Settings. Scheduled runs are skipped by the same check (the schedule's `lastSkippedAt` is set and the skip log lists `spend_limit_reached`). A queued run that comes due (for example the next run of a batch) is cancelled with `cancelReason = org_spend_limit_reached`, and the rest of its batch with it.
- **Runs in progress stop before their next model call.** The runner checks the limit when a step starts and again before every model call. Once it is reached, the step stops with `org_spend_limit_reached: …` and the run fails with `failureReason = org_spend_limit_reached`, like the hard per-run cap: PRs the run opened are commented on and closed, its changesets are marked blocked, and the branch stays for reference.
- The org dashboard, the project page and the Runs page show a "Monthly spend limit reached" banner.

Because other runs spend against the same limit at the same time, a model call that is already in flight finishes; the overshoot is at most one model call per running step.

## Where you see it

- **Settings → Monthly spend limit**: the limit in force (marked "default" when it is the default), month-to-date spend, remaining, a usage bar (amber at 80%, red at 100%), the 7-day forecast, and controls to change it, reset it to the default or turn it off (with a confirmation).
- **Org dashboard**: the projected month-end next to the limit, and the banner when the limit is reached.
- **Audit log**: `org.spend_limit.updated` / `org.spend_limit.disabled` with who changed it.

## Changing it (admins only)

API, as an org admin or owner (session or API key):

```
PATCH /v1/orgs/:slug/spend-cap
{ "monthlySpendCapUsd": 300 }      # set a limit (turns it back on if it was off)
{ "monthlySpendCapUsd": null }     # back to the default ($100)
{ "unlimited": true }              # turn it off
{ "unlimited": false }             # turn it back on
```

`GET /v1/orgs/:slug/spend-cap` (any member) returns:

- `monthlySpendCapUsd`: the org's own limit, with the same meaning as in the PATCH body: `null` = the default. It is kept while the limit is off.
- `unlimited`: the limit is turned off.
- `limitUsd`: the limit in force; `null` only when the limit is off.
- `limitSource` (`default` / `custom` / `off`), `defaultMonthlySpendCapUsd`, `monthToDateUsd`, `remainingUsd`, `exceeded`, `message`, `periodStart`, `resetsAt` and the forecast fields.

The PATCH returns the same shape.

Changes take effect on the next check (the next model call, run start or schedule tick); nothing needs a restart.

## Related limits

- **Daily budget** (`organizations.daily_budget_usd`): optional, off by default, checked when a step starts.
- **Per-run cap**: the hard USD cap picked in the Run now dialog and a budget profile's `run` cap. New projects' default lifecycle sets `budgetProfiles.default.run.usd: 10`, so each run is capped at $10 until the project changes it. The lower of the two wins; reaching it fails the run with `run_budget_exhausted`.

How these checks fit together when a run is triggered is drawn in [workflow engine § Run readiness](../02-architecture/06-workflow-engine.md#from-trigger-to-model-call).

- **Per-agent budgets** (`agents.<ref>.budget` / `runBudget` in `mergecrew.yaml`): `usd` sums each call's `usd_estimate`; `tokens` counts only the tokens new in each call (uncached input, cache writes and output; not cache reads), so a cached conversation is not counted again every turn.

## Related

- [Operator runbook → `budget_exhausted`](05-operator-runbook.md#budget-exhausted)
- [Spend forecast](13-spend-forecast.md)
- [AI abstraction layer → Usage and cost](../02-architecture/05-ai-abstraction-layer.md#usage-and-cost)
