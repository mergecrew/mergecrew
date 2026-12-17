# LLM providers

This page covers how to give your organization a language model to run agents on: the supported providers, how to add one, how Mergecrew picks a model for each agent, and what happens when a provider rate-limits you or runs out of credit.

Keys are bring-your-own. Each organization registers its own providers; there's no deployment-wide LLM key.

## Which providers are supported?

| Provider    | What you give it                                                     | Notes                                          |
| ----------- | -------------------------------------------------------------------- | ---------------------------------------------- |
| Anthropic   | An API key                                                           | Prompt caching is used automatically           |
| OpenAI      | An API key, and optionally an endpoint                               | Empty endpoint means `api.openai.com`          |
| AWS Bedrock | A region and either a Bedrock API key or an access key ID and secret | Never falls back to the host's AWS credentials |
| Ollama      | The server's URL                                                     | Models are discovered from the server          |

## How do I add a provider?

You need the admin role in the org.

1. Open **Org settings → LLM providers** and click to add one.
2. Pick the kind, give it a label (for example `anthropic-prod`), and fill in the credentials.
3. Optionally list models, comma-separated. Leave it empty to get the defaults below.
4. Save, then click **Test**. It makes a one-token call, so a bad key shows up now rather than in the middle of a run.

For Ollama, the URL must be reachable from the API and the runner. Private or loopback addresses (a local Ollama, or a Compose service name) are refused unless the operator sets `MERGECREW_ALLOW_PRIVATE_EGRESS=1` or lists the host in `MERGECREW_PRIVATE_EGRESS_ALLOW_HOSTS`. See [self-hosting](self-hosting.md).

## Can I point an OpenAI provider at another endpoint?

Yes. The OpenAI provider's **Endpoint** field is optional. Leave it empty to use OpenAI's API, `https://api.openai.com/v1`. Fill it in to send the provider's calls somewhere else, such as a gateway in front of OpenAI or a host that serves the OpenAI API.

- Enter the base URL, version path included. Calls go to `<endpoint>/responses`, `<endpoint>/chat/completions` and `<endpoint>/embeddings`, so for most hosts it ends in `/v1`.
- The provider's own API key is sent to the endpoint. A provider with an endpoint and no key can't make calls. To change the endpoint of a provider that has a key stored, enter the key again.
- The endpoint follows the same rules as an Ollama URL: http or https, reachable from the API and the runner, and no private or loopback address unless the operator allows it.
- Reasoning models (the o-series, and GPT-5 and later except their `-chat` variants) are called through the Responses API, with `store: false` and encrypted reasoning content. Other models use Chat Completions. Some OpenAI-compatible hosts serve only Chat Completions, or don't accept those options, so a reasoning model may fail there even when a chat model works.
- The default models below are OpenAI's. If the endpoint names its models differently, list them when you add the provider.
- When **Test** fails against a custom endpoint, it shows a generic error rather than what the endpoint answered, as it does for Ollama.

## Which models do I get by default?

If you don't list models, the provider starts with a mid-priced default and a cheap tier:

| Provider    | Default models                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------- |
| Anthropic   | `claude-sonnet-5-5`, `claude-haiku-5-5`                                                             |
| OpenAI      | `gpt-6.2-sol`, `gpt-6-luna`                                                                         |
| AWS Bedrock | `global.anthropic.claude-sonnet-5-5`, `global.anthropic.claude-haiku-5-5`, `global.amazon.ergo-1.0` |
| Ollama      | Whatever models are pulled on the server when you save it                                           |

The list is copied onto the provider when you create it, so later changes to these defaults never move an existing provider to another model. Edit the provider to add pricier models such as `claude-opus-5-5`, or to remove ones you don't want.

On Bedrock, the Claude models are served through `global.` inference profiles, which work from any region. Make sure the models are enabled for your AWS account.

## How does Mergecrew pick a model?

Three pieces decide which model an agent's turn runs on.

**The profile.** A profile is an ordered list of `provider/model` entries, edited under **Org settings → LLM profiles**. When you add your first provider, Mergecrew creates a profile called `default` listing that provider's models in order. Once a profile exists it's yours to edit; adding more providers doesn't change it, so add their models to the list yourself. Runs and nightly evals use one profile per org, the default profile: the one named `default`, or the oldest profile when none has that name. Keep a single profile, or keep the one you want runs to use named `default`.

**Capability routing.** Each agent needs certain capabilities: tool use, a long enough context window, vision for the design reviewer, and so on. Mergecrew walks the profile from the top and takes the first model, among the models declared on its provider, that has them. Capabilities come from the model catalog, unless the provider declares them for a model in `capabilityOverrides` (useful for a local model the catalog doesn't know). The optional per-agent capability routing in the profile (raw JSON) adds requirements for one agent kind:

```json
{ "planner": { "tools": true, "longContext": 200000 } }
```

**A per-agent model.** An agent's `model:` in the project's lifecycle YAML is tried before the profile. Write it as `<provider kind>/<model>` to use the first provider of that kind that declares the model:

```yaml
agents:
  coder:
    model: bedrock/global.amazon.ergo-1.0
  reviewer:
    model: anthropic/claude-sonnet-5-5
```

If that model isn't declared on any provider, or lacks a capability the agent needs, Mergecrew falls through to the profile. If nothing in the list fits, the step fails with `no provider available`.

Mergecrew doesn't switch providers when a call errors. A failed call fails the step, except for rate limits, below.

Provider failures show on the step with a plain explanation: `provider_out_of_credit` when the account is out of credit, `rate_limit_retries_exhausted` when the rate limit never cleared.

## How are my keys stored?

Keys and Bedrock credentials are encrypted at rest with envelope encryption: each value gets its own data key, wrapped with `KMS_MASTER_KEY` (AES-256-GCM). The API never returns a stored key; it only says whether one is set. In production the runner doesn't hold `KMS_MASTER_KEY`; it gets the decrypted keys it needs for one step from the API.

Generate the master key with `echo "base64:$(openssl rand -base64 32)"`. The API refuses to start in production with a missing or all-zero key. Keep a backup: without it, stored credentials can't be decrypted and have to be entered again.

## What happens when a provider rate-limits me?

When a call comes back rate-limited (HTTP 429, Anthropic `rate_limit_error`, OpenAI `rate_limit_exceeded`, Bedrock `ThrottlingException`) or overloaded (HTTP 529 or 503):

1. The step stops and the run shows as paused, with a rate-limit pause on its timeline.
2. Mergecrew waits for the provider's `retry-after`, or 60 seconds (30 for overload) when it doesn't send one, plus up to 30 seconds of random delay so paused runs don't all retry at once.
3. The run resumes and the step starts again from the top.

A step that is rate-limited 10 times in a row, with no model call going through in between, fails with `rate_limit_retries_exhausted` instead of pausing again.

Rate limits don't move the step to another provider. If you hit them often, raise your provider tier or put a model from a different provider earlier in the profile.

## What happens when I run out of credit?

The step fails right away; waiting wouldn't help. Add credit or check billing with the provider, or put a model from another provider first in the profile, then run it again.

- **OpenAI** reports exhausted quota as a 429 with the `insufficient_quota` code. Mergecrew tells it apart from a rate limit and fails the step with `provider_out_of_credit`.
- **Anthropic** billing errors (`billing_error`, HTTP 402) fail the step the same way. A low credit balance comes back as an ordinary request error, so the step fails with the provider's message; the run page explains it as out of credit.
- **Bedrock** quota limits arrive as throttling and are handled as rate limits.

To cap what Mergecrew itself spends, set the org's daily and monthly LLM limits in **Org settings**. See [guardrails](guardrails.md).

## Can I add a provider with the API?

Yes. Create an API key with the admin role under **Org settings → API keys**, then:

```sh
curl -sS -X POST https://api.example.com/v1/orgs/acme/llm/providers \
  -H "Authorization: Bearer $MERGECREW_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"kind":"anthropic","label":"anthropic-prod","apiKey":"'"$ANTHROPIC_API_KEY"'","validate":true}'
```

With `"validate": true`, nothing is saved if the test call fails. Add `"capabilityOverrides":{"models":["claude-sonnet-5-5"]}` to choose models. For Bedrock, send `awsRegion` with either `apiKey` (a Bedrock API key) or `awsAccessKeyId` and `awsSecretAccessKey`. For Ollama, send `endpoint`; for OpenAI, `endpoint` is optional. Profiles are under `/v1/orgs/<org>/llm/profiles`.

## Related

- [Getting started](getting-started.md): a first run with a local Ollama model
- [Concepts](concepts.md): agents and lifecycles
- [Evals](evals.md): comparing models on your own tasks
- [Troubleshooting](troubleshooting.md)
