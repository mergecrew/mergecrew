# Connect a repo and deploy targets

This page covers the two things a project needs before agents can ship anything: a GitHub repository connected through the Mergecrew GitHub App, and a dev deploy target that tells Mergecrew where changes land. It ends with the promotion strategy, which decides how approved changes reach production.

## Connect GitHub

Mergecrew reads your repo, pushes branches and opens pull requests through a GitHub App that you register and own. Each organization in Mergecrew binds its own installations of that App.

### Register the GitHub App

You only do this once per Mergecrew deployment. Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App** (under a user or an organization). The examples below use `app.example.com` for the web UI and `api.example.com` for the API; use your own hosts.

| Field                                                  | Value                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| GitHub App name                                        | Anything; its URL slug becomes `GITHUB_APP_SLUG`                  |
| Homepage URL                                           | `https://app.example.com`                                         |
| Callback URL                                           | `https://api.example.com/v1/integrations/github/install/callback` |
| Second callback URL (GitHub sign-in only)              | `https://app.example.com/api/auth/callback/github`                |
| Expire user authorization tokens                       | On (the default)                                                  |
| Request user authorization (OAuth) during installation | Optional; both settings work                                      |
| Setup URL (post-installation)                          | `https://api.example.com/v1/integrations/github/install/callback` |
| Redirect on update                                     | On                                                                |
| Webhook URL                                            | `https://api.example.com/v1/webhooks/github`                      |
| Webhook secret                                         | A long random string (`openssl rand -hex 32`)                     |

The Setup URL matters most. Without it, GitHub creates the installation but leaves you on GitHub's own settings page instead of sending you back to Mergecrew. The API callback must also be a registered Callback URL, because Mergecrew checks every installation with GitHub before it connects it to your org.

### Set the permissions and events

Repository permissions:

| Permission    | Access       | Used for                                                            |
| ------------- | ------------ | ------------------------------------------------------------------- |
| Contents      | Read & write | Cloning, pushing branches, release branches and tags                |
| Pull requests | Read & write | Opening, commenting on and reverting PRs                            |
| Issues        | Read & write | GitHub Issues as the task backlog                                   |
| Checks        | Read-only    | Reading CI results on PRs                                           |
| Actions       | Read & write | The GitHub Actions deploy adapter and the manual-workflow promotion |
| Deployments   | Read-only    | Optional: dev URLs from `workflow_output` (see below)               |
| Metadata      | Read-only    | Set automatically                                                   |
| Workflows     | No access    | Leave it off, so agent pushes can't change `.github/workflows/`     |

Organization permissions: **Members: Read-only**. Mergecrew uses it to check that the person installing the App on a GitHub organization is an admin there. Without it, installs on organizations fail with `installation_admin_required` (personal accounts still work).

Account permissions: **Email addresses: Read-only**, only if people sign in to Mergecrew with GitHub.

Events to subscribe to:

- **Issues**, so labelling an issue queues it as a task right away. Without it, a periodic pass picks issues up later.
- **Repository**, so a transferred repo stops being used.
- **Pull request**, so an approval request on a pull request someone merges or closes on GitHub is resolved right away. Without it, a periodic pass resolves it later.

GitHub always sends installation events. Mergecrew uses them to drop a binding when the App is uninstalled, pause it when it's suspended, and disconnect a repo removed from the installation.

Every token Mergecrew mints is scoped to the one connected repository and to the permissions that single operation needs. The App's permissions are the ceiling, not what each token carries.

### Generate keys and set the environment

On the App's page, note the **App ID** and **Client ID**, click **Generate a new client secret**, and under **Private keys** click **Generate a private key**. Then set these on the API (and the orchestrator, which reads `mergecrew.yaml` from repos):

```sh
GITHUB_APP_SLUG=your-app-slug            # from https://github.com/apps/<slug>
GITHUB_APP_ID=123456
GITHUB_APP_CLIENT_ID=Iv1.xxxxxxxxxxxx
GITHUB_APP_CLIENT_SECRET=xxxxxxxxxxxx
GITHUB_APP_PRIVATE_KEY_FILE=/app/secrets/github-app.pem   # or GITHUB_APP_PRIVATE_KEY="-----BEGIN ..."
GITHUB_APP_WEBHOOK_SECRET=xxxxxxxxxxxx   # the API rejects every webhook while this is empty
MERGECREW_PUBLIC_API_BASE_URL=https://api.example.com
WEB_BASE_URL=https://app.example.com
```

`GITHUB_APP_INSTALL_REDIRECT_URI` is optional. It defaults to `$MERGECREW_PUBLIC_API_BASE_URL/v1/integrations/github/install/callback`; if neither is set, GitHub uses the App's first Callback URL, so list the API callback first. See [self-hosting](self-hosting.md) for where these go in the Compose setup.

### Install the App and pick a repo

1. In Mergecrew, open the project setup wizard's repo step, or **Project → Settings → Repository**, and click **Install GitHub App**. You need the operator role or higher in the org. The button only shows once the App's variables above are set on the API; until then the repo step lists the ones still missing. Mergecrew never falls back to another deployment's App.
2. On GitHub, choose the account and the repositories to grant, then click **Install**.
3. GitHub sends you back through the API. If you haven't authorized the App before, GitHub asks you to, once.
4. Mergecrew checks that your GitHub user can administer the account the App was installed on, binds the installation to your org, and returns you to the page you started from.
5. Pick the repository from the dropdown and click **Connect**.

If your session expired on the way, sign in again and Mergecrew takes you back to the install.

On a local [development setup](development.md) without an App you can type `owner/repo` and connect it by hand. Runs can't clone that repo or open pull requests, so it's only for trying the UI. It's refused outside development and when demo mode is on.

An installation belongs to one Mergecrew org. Installing it from a second org fails with `installation_bound_to_other_org`; connect from the owning org or uninstall it there first.

### Choose the base branch

Mergecrew opens pull requests against the **Branch mergecrew opens PRs against** field in **Settings → Repository**. Leave it blank to use the repo's default branch, which suits trunk-based projects. If you keep a branch per environment (for example `develop` → dev, `main` → prod), point it at your integration branch.

Agents only treat issues and PRs as input when someone with write access to the repo opened them or applied the project's approval label (default `mergecrew:ready`). See [guardrails](guardrails.md) for the details.

### If the install doesn't finish

When the install fails, Mergecrew sends you back to the page you started from (the wizard, the project's settings or the org's **Today** page) with `?github_install_error=<code>` in the address, and a banner says what happened.

| What you see                                                    | Fix                                                                                                |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| No **Install GitHub App** button; the repo step lists variables | Register the App and set those variables on the API, then restart it                               |
| `?github_install_error=app_not_configured`                      | Same: no App is configured on this server                                                          |
| You stay on GitHub's installation settings page                 | Set the App's Setup URL to the API callback and install again                                      |
| `?github_install_error=oauth_not_configured`                    | Set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` on the API and restart it                |
| "The redirect_uri is not associated with this application"      | Add the API callback under the App's Callback URLs                                                 |
| `?github_install_error=bad_state`                               | The install link expired; click **Install GitHub App** again                                       |
| `?github_install_error=bad_callback`                            | You installed from GitHub directly, or the link was changed; start from **Install GitHub App**     |
| `?github_install_error=installation_not_accessible`             | Authorize with a GitHub account that can see that installation                                     |
| `?github_install_error=installation_admin_required`             | Install as an admin of that GitHub org, and give the App the Members read permission               |
| `?github_install_error=installation_bound_to_other_org`         | Connect from the Mergecrew org that owns the installation, or uninstall it there first             |
| `?github_install_error=github_verify_failed`                    | GitHub didn't answer while Mergecrew checked the installation; try again                           |
| `?github_install_error=upstream_<status>` or `confirm_<status>` | The API refused the step; check its logs. `confirm_403` means you need the operator role or higher |
| Repo dropdown is empty                                          | `GITHUB_APP_ID` or the private key is missing on the API, or the installation has no repos         |
| 403 "installation is not connected to this organization"        | Run **Install GitHub App** again from this org                                                     |

More in [troubleshooting](troubleshooting.md).

## Deploy targets

A deploy target tells Mergecrew where a project's changes go. The **dev** target is the one runs use: after an agent opens a PR, Mergecrew triggers or looks up the dev deploy for that PR's branch and records the URL on the change, so QA, design review and smoke checks have something to look at. Production isn't deployed through a target. It's shipped by the [promotion strategy](#promotion-strategy) after a human approves the digest.

Set targets in **Project → Settings → Deploy targets**. The wizard starts you on **External CI/CD** with just a URL; switch adapters later in settings. A project has at most one target per kind (`dev`, `staging`, `prod`). Runs only deploy the `dev` target; `staging` and `prod` rows are stored for reference and nothing deploys them.

After triggering a dev deploy, the run follows it for up to `MERGECREW_DEV_DEPLOY_WAIT_MS` (runner env, default 10 minutes, `0` to only check once) and records the deploy's status (`success`, `failed`, `cancelled`, or the last status seen) and URL on the change.

Mergecrew won't auto-deploy a change that touches CI or deploy workflows, Dockerfiles or infrastructure code. Those changes wait for a human.

### Pick an adapter

| Adapter                     | Use it when                                                     | Credentials                            |
| --------------------------- | --------------------------------------------------------------- | -------------------------------------- |
| External CI/CD              | Your own pipeline already deploys; Mergecrew only needs the URL | None                                   |
| GitHub Actions (`observe`)  | A workflow already runs on push and deploys                     | The GitHub App (Actions read)          |
| GitHub Actions (`dispatch`) | You want Mergecrew to start a `workflow_dispatch` workflow      | The GitHub App (Actions write)         |
| Vercel, Netlify, Render     | The provider builds from your Git repo                          | Operator token on the runner           |
| AWS (direct SDK)            | Lambda, ECS or S3 + CloudFront updated by API call              | Operator AWS credentials on the runner |

Vercel, Netlify, Render and AWS use credentials the operator sets on the runner (`VERCEL_TOKEN`, `NETLIFY_TOKEN`, `RENDER_TOKEN`, the `AWS_*` variables), not per-org secrets. So only orgs the operator trusts (`MERGECREW_TRUSTED_ORG_IDS` / `MERGECREW_OWNER_ORG_ID`) see them in the picker and can save them; everyone else uses External CI/CD or GitHub Actions. A target on one of them saved by an org that isn't trusted (or no longer is) shows a note in settings, and runs skip it. Fly.io and Railway aren't offered: runs can't deploy through them, so deploy those platforms from a GitHub Actions workflow or your own CI. A Fly.io or Railway target saved earlier still shows in settings, runs skip it with a log line, and saving it needs another adapter.

When in doubt, start with External CI/CD and move to a richer adapter later.

### External CI/CD

Your pipeline (GitHub Actions, GitLab CI, Jenkins, anything) deploys on merge to a stable URL. Mergecrew makes no calls and treats the deploy as done right away.

```json
{ "kind": "dev", "adapterId": "external-ci", "config": { "urlFixed": "https://dev.example.com" } }
```

### GitHub Actions: push-triggered dev, manual prod gate

This is the common shape for a container service (ECS, Kubernetes, Fly.io via CI): pushing a branch runs `deploy-dev.yml`, and production is a separate `workflow_dispatch` workflow a person approves.

Dev target in `observe` mode. Mergecrew doesn't start anything; it waits up to `observeFindTimeoutMs` (default 60 s) for your workflow's run on the agent's branch to appear, and fails with a clear message if none does.

```json
{
  "kind": "dev",
  "adapterId": "github-actions",
  "config": {
    "installationId": "12345678",
    "repoFullName": "acme/web",
    "workflowFilename": "deploy-dev.yml",
    "triggerMode": "observe",
    "urlResolution": "pattern",
    "urlPattern": "https://${branch}.preview.example.com"
  }
}
```

Use `"urlResolution": "fixed"` with `"urlFixed": "https://dev.example.com"` when every change lands on one dev URL. In a pattern, `${branch}` is the PR branch, inserted as-is (so make sure your preview hosts can handle branch names), and `${sha}` is its head commit. External CI/CD's `urlPattern` takes the same placeholders.

With `"urlResolution": "workflow_output"`, Mergecrew reads the URL your deploy job reports as its environment URL. GitHub records it as a deployment for the run's commit; this needs the App's **Deployments: Read** permission. If Mergecrew can't read it, the runner logs a warning and the change gets no URL.

```yaml
jobs:
  deploy:
    environment:
      name: dev
      url: ${{ steps.deploy.outputs.url }}
```

For the prod gate, set the promotion strategy to [release branch + manual workflow](#release-branch--manual-workflow) and point it at `deploy-prod.yml`. Mergecrew only dispatches it when someone clicks **Promote** in the digest.

If you'd rather have Mergecrew start the dev deploy too, use `"triggerMode": "dispatch"`. The workflow needs `on: workflow_dispatch` with any inputs you template. `${ref.branch}` is the PR branch and `${ref.sha}` its head commit:

```json
"triggerMode": "dispatch",
"inputsTemplate": { "branch": "${ref.branch}", "sha": "${ref.sha}" }
```

Also declare an input named `mergecrew_correlation_id` and put its value in a job name, so Mergecrew can tell its run apart from others on the same branch. If the workflow doesn't declare it, GitHub rejects the input; Mergecrew then dispatches again without it, logs a warning, and picks the newest dispatched run on the branch.

The installation must be bound to your org, and the onboarding smoke test in **Settings → Onboarding smoke test** works with this adapter only.

In the production Compose setup the runner doesn't hold the GitHub App key. There the API starts the dispatch workflow for the runner (only the stored dev workflow, only on a changeset branch with a PR) and the runner gets a read-only Actions token to follow the run. This only covers the project's connected repository: a target whose workflow lives in another repository is skipped by runs there.

### Vercel

Vercel imports the repo. Mergecrew asks Vercel's API for a deployment of the agent's branch. The token is `VERCEL_TOKEN` on the runner.

```json
{
  "kind": "dev",
  "adapterId": "vercel",
  "config": {
    "projectId": "prj_XXXXXXXXXXXXXXXX",
    "teamId": "team_XXXXXXXXXXXX",
    "target": "preview",
    "repoSlug": "acme/web"
  }
}
```

Leave out `teamId` for a personal account.

### Netlify and Render

Mergecrew asks the provider to build. The provider picks the branch from its own site or service settings, so these fit a dev site that tracks your base branch. Tokens are `NETLIFY_TOKEN` and `RENDER_TOKEN` on the runner.

```json
{
  "kind": "dev",
  "adapterId": "netlify",
  "config": { "siteId": "12345678-aaaa-bbbb-cccc-dddddddddddd" }
}
```

```json
{ "kind": "dev", "adapterId": "render", "config": { "serviceId": "srv-abc123def456" } }
```

Netlify's `siteId` is the API ID under **Site configuration → Site details**, not the site name.

### If a deploy doesn't happen

Check the runner logs for the project. A skipped target logs `dev deploy disabled:` with the reason: the adapter isn't available to the org, the provider token isn't set, the GitHub installation isn't bound to the org, the workflow is in another repository than the connected one, or runs don't support the adapter. A target disabled because its installation changed stays off until you save it again in settings.

## Promotion strategy

The digest is where a person picks which dev changes go to production. The promotion strategy, in **Project → Settings → Promotion strategy**, decides what **Promote** does with that pick. Production never ships without that click.

For every strategy except single environment and deferred, Promote:

1. Cuts a branch named `mergecrew/release-YYYY-MM-DD-<id>` from your release branch.
2. Cherry-picks each approved change's merge commit, oldest first.
3. Pushes that branch. Mergecrew never pushes to the release branch itself.

If a cherry-pick conflicts, Promote stops, pushes what applied cleanly, and the digest lists the conflicting files. **Drop** works the same in every strategy: it opens a revert PR on your base branch.

The release branch defaults to the base branch from [Choose the base branch](#choose-the-base-branch). All strategies below except single environment and deferred require a prod URL.

### Release branch + auto-deploy

Your CI deploys production from the release branch. Merge the pushed `mergecrew/release-*` branch into it (or have CI deploy from `mergecrew/release-*` branches) and your existing pipeline ships.

```json
{ "kind": "auto_deploy", "releaseBranch": "main", "prodUrl": "https://app.example.com" }
```

### Release branch + manual workflow

After pushing the release branch, Mergecrew dispatches your workflow on it, passing one input if you set the key and value. The GitHub App needs Actions write.

```json
{
  "kind": "manual_workflow",
  "releaseBranch": "main",
  "workflowFilename": "deploy-prod.yml",
  "envInputKey": "environment",
  "envInputValue": "prod",
  "prodUrl": "https://app.example.com"
}
```

### Tag-driven

Mergecrew pushes the release branch and an annotated tag at its head. `${YYYY-MM-DD}` (UTC date) and `${shortSha}` are filled in.

```json
{
  "kind": "tag_driven",
  "tagPattern": "v${YYYY-MM-DD}-${shortSha}",
  "prodUrl": "https://app.example.com"
}
```

### Single environment

Dev is production. Promote becomes **Mark reviewed**: no git operations, the approved changes leave the digest and the review is recorded in the audit log.

```json
{ "kind": "single_env" }
```

### Deferred

Pick this in the wizard if you haven't decided. Runs and the digest keep working, but Promote is refused until you choose a real strategy. Switching later keeps the digest history.

```json
{ "kind": "deferred" }
```

## Related

- [Getting started](getting-started.md)
- [Concepts](concepts.md): runs, changesets, the digest
- [Guardrails](guardrails.md): approval labels, blast radius, spend limits
- [Self-hosting](self-hosting.md): environment variables and trusted orgs
