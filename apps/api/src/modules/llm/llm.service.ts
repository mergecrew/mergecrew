import { Injectable } from '@nestjs/common';
import { HumanMessage } from '@langchain/core/messages';
import {
  ProviderRegistry,
  CapabilityRouter,
  CircuitBreaker,
  chat,
  probeOllama,
  capabilitiesFor,
  encodeBedrockCredential,
  providerConfigFromRow,
  DEFAULT_OLLAMA_MODEL,
} from '@mergecrew/llm';
import { assertSafeUrl, describeEgressError, SafeFetchError, UnsafeEgressError } from '@mergecrew/net';
import type { ModelCapability } from '@mergecrew/domain';
import { NotFoundError, ProviderUnavailableError, ValidationError } from '@mergecrew/domain';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { CryptoService } from '../../common/crypto.service.js';

export function defaultProbeModel(kind: string): string | undefined {
  // The cheap tier of each provider, for connectivity checks. Customers
  // can still override via the request body if these aren't available
  // on their account.
  if (kind === 'anthropic') return 'claude-haiku-5-5';
  if (kind === 'openai') return 'gpt-6-luna';
  if (kind === 'bedrock') return 'global.anthropic.claude-haiku-5-5';
  if (kind === 'ollama') return DEFAULT_OLLAMA_MODEL;
  return undefined;
}

// Initial model list seeded into `capabilityOverrides.models` when an
// admin creates a hosted-API provider without declaring any models: the
// provider's lowest-priced current flagship first (the default profile
// prefers it), then its cheap tier. Pricier flagships (Claude Opus 5.5,
// Fable, GPT-6.3 Astra) stay in the catalog and price list, so an admin
// can still pick them. Both match the catalog prefixes in
// `packages/llm/src/models.ts`, so `capabilitiesFor()` gives them the
// tools + long-context profile the planner/coder/reviewer require.
//
// The list is copied into the provider row (and the default profile)
// when the provider is created, so changing it here never changes the
// model an existing provider or project runs on.
//
// Ollama is excluded because `createProvider` already auto-probes the
// endpoint and discovers the real list of pulled models.
export function defaultModelsForKind(kind: string): string[] {
  if (kind === 'anthropic') return ['claude-sonnet-5-5', 'claude-haiku-5-5'];
  if (kind === 'openai') return ['gpt-6.2-sol', 'gpt-6-luna'];
  if (kind === 'bedrock')
    // Bedrock serves these through inference profiles only (no bare
    // on-demand model ID); `global.` works from every region. Ergo comes
    // last so the default profile keeps preferring Claude; an agent picks
    // it with `model: bedrock/global.amazon.ergo-1.0`.
    return [
      'global.anthropic.claude-sonnet-5-5',
      'global.anthropic.claude-haiku-5-5',
      'global.amazon.ergo-1.0',
    ];
  return [];
}

type ProviderKindInput = 'anthropic' | 'openai' | 'bedrock' | 'ollama';

export interface AwsCredentialInput {
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  awsSessionToken?: string;
  awsRegion?: string;
}

function hasAwsInput(input: AwsCredentialInput): boolean {
  return Boolean(input.awsAccessKeyId || input.awsSecretAccessKey || input.awsSessionToken || input.awsRegion);
}

const ENDPOINT_NOT_ALLOWED =
  'Endpoint is not allowed or could not be resolved. Use a publicly reachable http(s) URL.';

/**
 * Tenant-supplied endpoints (Ollama, and an OpenAI provider's optional
 * override) are fetched server-side (probe, test, runner), so they're
 * vetted at write time as well as on every request.
 * Private/loopback endpoints need the operator opt-in
 * (`MERGECREW_ALLOW_PRIVATE_EGRESS=1` or `MERGECREW_PRIVATE_EGRESS_ALLOW_HOSTS`).
 */
async function vetEndpoint(endpoint: string): Promise<void> {
  try {
    await assertSafeUrl(endpoint);
  } catch {
    throw new ValidationError(ENDPOINT_NOT_ALLOWED);
  }
}

/** An OpenAI endpoint override, or null for the default (api.openai.com). */
async function openAIEndpointOrNull(endpoint: string | null | undefined): Promise<string | null> {
  const e = endpoint?.trim();
  if (!e) return null;
  await vetEndpoint(e);
  return e;
}

/** `apiKey` on a Bedrock provider is a Bedrock API key (bearer token). */
function encodeBedrockOrThrow(input: AwsCredentialInput & { apiKey?: string | null }): string {
  try {
    return encodeBedrockCredential({
      accessKeyId: input.awsAccessKeyId,
      secretAccessKey: input.awsSecretAccessKey,
      sessionToken: input.awsSessionToken,
      apiKey: input.apiKey ?? undefined,
      region: input.awsRegion,
    });
  } catch (e) {
    throw new ValidationError((e as Error).message);
  }
}

/**
 * Reduce a provider-call failure to something safe to show the admin.
 * Ollama endpoints and OpenAI endpoint overrides are tenant-chosen, so
 * nothing upstream-derived (status text, body, URL) is echoed for them;
 * hosted-API providers on their fixed vendor endpoints keep their SDK
 * messages ("invalid x-api-key"), truncated.
 */
function describeProviderError(
  row: { kind: string; endpoint: string | null },
  e: unknown,
  timedOut: boolean,
): string {
  if (timedOut) return 'timeout after 5s';
  const chain: unknown[] = [];
  for (let cur: unknown = e, i = 0; cur && i < 5; cur = (cur as { cause?: unknown }).cause, i++) chain.push(cur);
  const egress = chain.find((c) => c instanceof UnsafeEgressError || c instanceof SafeFetchError);
  if (egress) return describeEgressError(egress);
  if (row.kind === 'ollama') return 'Request to the Ollama endpoint failed.';
  if (row.kind === 'openai' && row.endpoint) {
    if (e instanceof ProviderUnavailableError) return e.message;
    return 'Request to the OpenAI endpoint failed.';
  }
  const msg = String((e as { message?: unknown })?.message ?? e);
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}

type ProviderRow = Parameters<typeof capabilityMapFor>[0] & {
  id: string;
  kind: string;
  label: string;
  endpoint: string | null;
  credentialCiphertext: Uint8Array | null;
  capabilityOverrides: unknown;
  createdAt: Date;
};

/**
 * What the API returns for a provider. Never the credential, encrypted or
 * not: `hasCredential` says whether one is stored.
 */
export function providerView(r: ProviderRow) {
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    endpoint: r.endpoint,
    hasCredential: r.credentialCiphertext !== null && r.credentialCiphertext !== undefined,
    capabilityOverrides: r.capabilityOverrides,
    // Per-model capability map. The UI uses this to render a vision chip
    // (and could surface other flags later) without re-deriving from
    // model id strings client-side.
    modelCapabilities: capabilityMapFor(r),
    createdAt: r.createdAt,
  };
}

@Injectable()
export class LlmService {
  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private crypto: CryptoService,
  ) {}

  async listProviders() {
    const t = this.tenant.require();
    const rows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.findMany({ where: { organizationId: t.organizationId } }),
    );
    return rows.map(providerView);
  }

  async createProvider(
    input: {
      kind: ProviderKindInput;
      label: string;
      apiKey?: string;
      endpoint?: string;
      capabilityOverrides?: Record<string, unknown>;
      /**
       * Probe the provider with a one-token test call before keeping it
       * (#871). On failure nothing is saved and a 400 explains why, so a
       * bad key can't make the provider look configured.
       */
      validate?: boolean;
    } & AwsCredentialInput,
  ) {
    const t = this.tenant.require();
    if (!['anthropic', 'openai', 'bedrock', 'ollama'].includes(input.kind))
      throw new ValidationError('unknown provider kind');

    let ciphertext: Uint8Array<ArrayBuffer> | null = null;
    if (input.kind === 'bedrock') {
      // Bedrock is authorised with the tenant's own credentials (a Bedrock
      // API key, or AWS access keys), never the deployment's. Require
      // them up front.
      ciphertext = this.crypto.encrypt(encodeBedrockOrThrow(input));
    } else {
      if (hasAwsInput(input)) throw new ValidationError('AWS credentials are only valid for Bedrock providers.');
      ciphertext = input.apiKey ? this.crypto.encrypt(input.apiKey) : null;
    }
    if (input.kind === 'ollama') {
      if (!input.endpoint) throw new ValidationError('Ollama providers require an endpoint URL.');
      await vetEndpoint(input.endpoint);
    }
    const endpoint =
      input.kind === 'openai'
        ? await openAIEndpointOrNull(input.endpoint)
        : (input.endpoint ?? null);
    let overrides = (input.capabilityOverrides ?? null) as Record<string, unknown> | null;

    // Auto-populate models when admin didn't provide any. Explicit user
    // input always wins. For Ollama we probe the live endpoint; for the
    // hosted APIs (OpenAI/Anthropic/Bedrock) there is no discovery
    // endpoint we can call, so we fall back to a known-good default
    // list so the very first run after "added my API key" doesn't fail
    // with `no provider satisfies capability …`. Operators can prune
    // the list afterwards via the providers UI.
    const declaredModels = (overrides as { models?: unknown } | null)?.models;
    const hasModels = Array.isArray(declaredModels) && declaredModels.length > 0;
    if (!hasModels) {
      if (input.kind === 'ollama' && input.endpoint) {
        const r = await probeOllama(input.endpoint);
        if (r.ok && r.models.length > 0) {
          overrides = { ...(overrides ?? {}), models: r.models };
        }
      } else if (input.kind !== 'ollama') {
        const defaults = defaultModelsForKind(input.kind);
        if (defaults.length > 0) overrides = { ...(overrides ?? {}), models: defaults };
      }
    }

    const created = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.create({
        data: {
          organizationId: t.organizationId,
          kind: input.kind,
          label: input.label,
          endpoint,
          credentialCiphertext: ciphertext,
          capabilityOverrides: overrides as any,
        },
      }),
    );

    // Seed a default LlmProfile on first provider so the runner has
    // somewhere to look. Without this, `profiles[0]` in
    // apps/runner/src/step.ts falls through to an empty `preferenceOrder`
    // and the router throws `no provider satisfies capability` even
    // though a valid provider+model exists. We only auto-create when the
    // org has zero profiles — once a profile exists (auto or hand-rolled),
    // the admin owns it.
    const providerModels = ((overrides as { models?: unknown } | null)?.models ?? []) as string[];
    let seededProfileId: string | null = null;
    if (providerModels.length > 0) {
      const existingProfileCount = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.llmProfile.count({ where: { organizationId: t.organizationId } }),
      );
      if (existingProfileCount === 0) {
        const profile = await this.prisma.withTenant(t.organizationId, (tx) =>
          tx.llmProfile.create({
            data: {
              organizationId: t.organizationId,
              name: 'default',
              preferenceOrder: providerModels.map((m) => `${created.id}/${m}`) as any,
              capabilityRouting: {} as any,
            },
          }),
        );
        seededProfileId = profile.id;
      }
    }

    if (input.validate) {
      const probe =
        input.kind === 'ollama' && providerModels.length === 0
          ? {
              ok: false as const,
              error:
                'No models were found at that endpoint. Pull a model on the Ollama server first.',
            }
          : await this.testProvider(created.id, {
              // The kind's cheap model when it's declared: a one-token call.
              modelId: providerModels.find((m) => m === defaultProbeModel(input.kind)),
            });
      if (!probe.ok) {
        // Undo the create (and the default profile it seeded) so the org
        // isn't left with a provider that looks configured but can't run.
        await this.prisma.withTenant(t.organizationId, async (tx) => {
          if (seededProfileId) {
            await tx.llmProfile.deleteMany({
              where: { id: seededProfileId, organizationId: t.organizationId },
            });
          }
          await tx.llmProvider.deleteMany({
            where: { id: created.id, organizationId: t.organizationId },
          });
        });
        throw new ValidationError(`The provider didn't accept a test call: ${probe.error}`, {
          field: 'credentials',
          reason: probe.error,
        });
      }
    }

    return providerView(created);
  }

  async updateProvider(
    id: string,
    input: {
      label?: string;
      endpoint?: string | null;
      apiKey?: string | null;
      capabilityOverrides?: Record<string, unknown> | null;
    } & AwsCredentialInput,
  ) {
    const t = this.tenant.require();
    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.findFirst({ where: { id, organizationId: t.organizationId } }),
    );
    if (!row) throw new NotFoundError();
    const data: Record<string, unknown> = {};
    if (input.label !== undefined) data.label = input.label;
    if (input.endpoint !== undefined && row.kind === 'openai') {
      data.endpoint = await openAIEndpointOrNull(input.endpoint);
      // A stored key is never returned, so it only goes to the endpoint
      // it was entered for: moving the provider to another endpoint
      // needs the key again (or no key).
      const keepsKey = row.credentialCiphertext !== null && input.apiKey === undefined;
      if (data.endpoint !== (row.endpoint || null) && keepsKey) {
        throw new ValidationError('Enter the API key again to change the endpoint.', {
          field: 'apiKey',
        });
      }
    } else if (input.endpoint !== undefined) {
      if (row.kind === 'ollama' && input.endpoint) await vetEndpoint(input.endpoint);
      data.endpoint = input.endpoint;
    }
    if (row.kind === 'bedrock') {
      // Credentials are replaced as a set (API key or key id + secret,
      // plus region); omitting them keeps the stored set.
      if (input.apiKey || hasAwsInput(input)) {
        data.credentialCiphertext = this.crypto.encrypt(encodeBedrockOrThrow(input));
      }
    } else {
      if (hasAwsInput(input)) throw new ValidationError('AWS credentials are only valid for Bedrock providers.');
      if (input.apiKey !== undefined) {
        data.credentialCiphertext = input.apiKey === null ? null : this.crypto.encrypt(input.apiKey);
      }
    }
    if (input.capabilityOverrides !== undefined) {
      data.capabilityOverrides = input.capabilityOverrides as any;
    }
    // Explicit org predicate on both the existence check and the write —
    // never rely on RLS alone for cross-tenant isolation.
    return this.prisma.withTenant(t.organizationId, async (tx) => {
      const found = await tx.llmProvider.findFirst({
        where: { id, organizationId: t.organizationId },
        select: { id: true },
      });
      if (!found) throw new NotFoundError();
      return providerView(
        await tx.llmProvider.update({ where: { id, organizationId: t.organizationId }, data }),
      );
    });
  }

  async deleteProvider(id: string) {
    const t = this.tenant.require();
    const { count } = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.deleteMany({ where: { id, organizationId: t.organizationId } }),
    );
    if (count === 0) throw new NotFoundError();
  }

  /**
   * Probe an Ollama provider's endpoint and persist the discovered models
   * into `capabilityOverrides.models`. Existing override fields besides
   * `models` are preserved. Non-ollama providers and providers without an
   * endpoint return an error rather than silently doing nothing.
   */
  async probeProvider(
    id: string,
  ): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
    const t = this.tenant.require();
    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.findFirst({ where: { id, organizationId: t.organizationId } }),
    );
    if (!row) throw new NotFoundError();
    if (row.kind !== 'ollama') {
      return { ok: false, error: 'Probe is only supported for Ollama providers.' };
    }
    if (!row.endpoint) {
      return { ok: false, error: 'provider has no endpoint configured' };
    }
    const r = await probeOllama(row.endpoint);
    if (!r.ok) return { ok: false, error: r.error };

    const existing = (row.capabilityOverrides as Record<string, unknown> | null) ?? {};
    const merged = { ...existing, models: r.models };
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.update({
        where: { id, organizationId: t.organizationId },
        data: { capabilityOverrides: merged as any },
      }),
    );
    return { ok: true, models: r.models };
  }

  /**
   * One-shot probe of a provider: build the model, send "ping", measure
   * the round-trip. 5s ceiling. Returns a small, UI-displayable shape.
   * The optional `modelId` overrides the first declared model on the
   * provider (useful when models[] is not populated).
   */
  async testProvider(
    id: string,
    opts: { modelId?: string } = {},
  ): Promise<
    | { ok: true; modelId: string; latencyMs: number; reply: string }
    | { ok: false; error: string }
  > {
    const t = this.tenant.require();
    const row = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.findFirst({ where: { id, organizationId: t.organizationId } }),
    );
    if (!row) throw new NotFoundError();

    const declared = ((row.capabilityOverrides as any)?.models ?? []) as string[];
    const modelId = opts.modelId ?? declared[0] ?? defaultProbeModel(row.kind);
    if (!modelId) {
      return {
        ok: false,
        error: 'No model id declared on the provider and no default available for this kind.',
      };
    }

    // Credentials (and, for Bedrock, region) come from the row only — no
    // deployment-level AWS fallback.
    const registry = new ProviderRegistry([
      { ...providerConfigFromRow(row, (b) => this.crypto.decrypt(b)), models: declared, capabilityOverrides: undefined },
    ]);

    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), 5_000);
    try {
      const r = await chat({
        registry,
        providerId: row.id,
        modelId,
        messages: [new HumanMessage('ping')],
        signal: ac.signal,
        maxTokens: 16,
        temperature: 0,
      });
      return {
        ok: true,
        modelId,
        latencyMs: r.latencyMs,
        reply: r.content.slice(0, 240),
      };
    } catch (e: unknown) {
      return { ok: false, error: describeProviderError(row, e, ac.signal.aborted) };
    } finally {
      clearTimeout(timeout);
    }
  }

  async listProfiles() {
    const t = this.tenant.require();
    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProfile.findMany({ where: { organizationId: t.organizationId } }),
    );
  }

  async createProfile(input: {
    name: string;
    preferenceOrder: string[];
    capabilityRouting: Record<string, unknown>;
  }) {
    const t = this.tenant.require();
    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProfile.create({
        data: {
          organizationId: t.organizationId,
          name: input.name,
          preferenceOrder: input.preferenceOrder as any,
          capabilityRouting: input.capabilityRouting as any,
        },
      }),
    );
  }

  async updateProfile(
    id: string,
    input: {
      name?: string;
      preferenceOrder?: string[];
      capabilityRouting?: Record<string, unknown>;
    },
  ) {
    const t = this.tenant.require();
    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.preferenceOrder !== undefined) data.preferenceOrder = input.preferenceOrder as any;
    if (input.capabilityRouting !== undefined) data.capabilityRouting = input.capabilityRouting as any;
    return this.prisma.withTenant(t.organizationId, async (tx) => {
      const found = await tx.llmProfile.findFirst({
        where: { id, organizationId: t.organizationId },
        select: { id: true },
      });
      if (!found) throw new NotFoundError();
      return tx.llmProfile.update({ where: { id, organizationId: t.organizationId }, data });
    });
  }

  async deleteProfile(id: string) {
    const t = this.tenant.require();
    const { count } = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProfile.deleteMany({ where: { id, organizationId: t.organizationId } }),
    );
    if (count === 0) throw new NotFoundError();
  }

  /**
   * Build a registry + router for the given org. Used by the runner / API
   * "probe" calls. The returned router holds in-memory provider instances —
   * caller is responsible for not retaining beyond a request cycle.
   */
  async buildRouterForOrg(): Promise<{ router: CapabilityRouter; profiles: any[] }> {
    const t = this.tenant.require();
    const providers = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.llmProvider.findMany({ where: { organizationId: t.organizationId } }),
    );
    const configs = providers.map((p) => providerConfigFromRow(p, (b) => this.crypto.decrypt(b)));
    const registry = new ProviderRegistry(configs);
    const router = new CapabilityRouter(registry, new CircuitBreaker());
    const profiles = await this.listProfiles();
    return { router, profiles };
  }
}

/**
 * Map model id → capabilities for a stored LlmProvider row, without needing
 * the credential. `capabilitiesFor()` is pure on (kind, modelId, overrides),
 * so we can compute this server-side and ship it to the UI.
 */
function capabilityMapFor(row: {
  kind: string;
  endpoint: string | null;
  capabilityOverrides: unknown;
}): Record<string, ModelCapability> {
  const overrides = (row.capabilityOverrides ?? {}) as Record<string, unknown>;
  const models = Array.isArray((overrides as { models?: unknown }).models)
    ? ((overrides as { models?: string[] }).models ?? [])
    : [];
  if (models.length === 0) return {};
  const cfg = {
    id: '__capability_only__',
    kind: row.kind as 'anthropic' | 'openai' | 'bedrock' | 'ollama',
    endpoint: row.endpoint ?? undefined,
    models,
    capabilityOverrides: overrides as Record<string, ModelCapability>,
  };
  const out: Record<string, ModelCapability> = {};
  for (const m of models) {
    out[m] = capabilitiesFor(cfg, m);
  }
  return out;
}
