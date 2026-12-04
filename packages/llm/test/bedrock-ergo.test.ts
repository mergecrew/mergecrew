/**
 * Amazon Ergo on Bedrock, Bedrock API keys, and per-agent model pinning
 * by provider kind (`bedrock/global.amazon.ergo-1.0`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HumanMessage } from '@langchain/core/messages';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import {
  CapabilityRouter,
  CircuitBreaker,
  ProviderRegistry,
  agentModelOverride,
  buildBedrockClient,
  buildChatModel,
  capabilitiesFor,
  decodeBedrockCredential,
  defaultMaxTokens,
  encodeBedrockCredential,
  modelSpec,
  priceCandidates,
  providerConfigFromRow,
  type LlmProfile,
  type ProviderConfig,
} from '../src/index.js';

const ERGO = 'global.amazon.ergo-1.0';
const SONNET = 'claude-sonnet-5-5';
const API_KEY = 'ABSKQmVkcm9ja0FQSUtleS10ZXN0LWtleS1mb3ItdW5pdC10ZXN0cw==';
const AWS_KEYS = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};

const bedrockKey: ProviderConfig = {
  id: 'bedrock-1',
  kind: 'bedrock',
  awsRegion: 'us-west-2',
  awsBearerToken: API_KEY,
  models: [ERGO],
};
const bedrockAwsKeys: ProviderConfig = {
  id: 'bedrock-2',
  kind: 'bedrock',
  awsRegion: 'us-west-2',
  awsCredentials: AWS_KEYS,
  models: [ERGO],
};
const anthropic: ProviderConfig = {
  id: 'anthropic-1',
  kind: 'anthropic',
  apiKey: 'sk-test',
  models: [SONNET],
};

describe('Ergo in the model catalog', () => {
  it.each([ERGO, 'us.amazon.ergo-1.0', 'amazon.ergo-1.0'])('knows %s', (id) => {
    const spec = modelSpec('bedrock', id);
    expect(spec).toMatchObject({
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      vision: false,
    });
  });

  it('routes Ergo as a tool-calling, 1M-context, text-only reasoning model', () => {
    expect(capabilitiesFor(bedrockKey, ERGO)).toMatchObject({
      tools: true,
      vision: false,
      reasoning: true,
      longContext: 1_000_000,
    });
  });

  it('asks for the non-streaming output cap, which leaves room for reasoning', () => {
    expect(defaultMaxTokens('bedrock', ERGO)).toBe(21_000);
  });

  it('sends no temperature (reasoning model) and keeps the output floor', () => {
    const m = buildChatModel(bedrockKey, ERGO, { temperature: 0.2 }) as any;
    expect(m.temperature).toBeUndefined();
    expect(m.maxTokens).toBe(21_000);
  });

  it('prices the us. profile off the global row with the regional premium', () => {
    expect(priceCandidates('bedrock', 'us.amazon.ergo-1.0')).toContainEqual({
      modelId: ERGO,
      multiplier: 1.1,
    });
  });
});

describe('Bedrock API keys', () => {
  it('round-trips an API key with its region', () => {
    const blob = encodeBedrockCredential({ apiKey: API_KEY, region: 'us-west-2' });
    expect(decodeBedrockCredential(blob)).toEqual({ region: 'us-west-2', apiKey: API_KEY });
  });

  it.each([
    ['no region', { apiKey: API_KEY }],
    ['bad region', { apiKey: API_KEY, region: 'not a region' }],
    ['API key and AWS keys together', { apiKey: API_KEY, region: 'us-west-2', ...AWS_KEYS }],
    ['malformed key', { apiKey: 'has spaces in it and more', region: 'us-west-2' }],
  ])('rejects %s', (_label, input) => {
    expect(() => encodeBedrockCredential(input)).toThrow();
  });

  it('decodes a stored API key into the provider config', () => {
    const cfg = providerConfigFromRow(
      {
        id: 'b',
        kind: 'bedrock',
        endpoint: null,
        credentialCiphertext: encodeBedrockCredential({ apiKey: API_KEY, region: 'us-west-2' }),
        capabilityOverrides: { models: [ERGO] },
      },
      (s: string) => s,
    );
    expect(cfg).toMatchObject({ awsRegion: 'us-west-2', awsBearerToken: API_KEY, models: [ERGO] });
    expect(cfg.awsCredentials).toBeUndefined();
  });
});

/**
 * What the provider's client actually puts on the wire: the request is
 * captured at the HTTP handler, after signing, and never sent.
 */
async function authorizationSent(cfg: ProviderConfig): Promise<string> {
  const client = buildBedrockClient(cfg);
  let auth = '';
  (client.config as any).requestHandler = {
    handle: async (req: { headers: Record<string, string> }) => {
      auth = req.headers.authorization ?? req.headers.Authorization ?? '';
      throw new Error('captured');
    },
  };
  await expect(
    client.send(
      new ConverseCommand({
        modelId: ERGO,
        messages: [{ role: 'user', content: [{ text: 'hi' }] }],
      }),
    ),
  ).rejects.toThrow('captured');
  return auth;
}

describe('Bedrock client auth uses only the provider’s own credentials', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    // A deployment-level token and keys that must never be used for a tenant.
    process.env.AWS_BEARER_TOKEN_BEDROCK = 'ambient-deployment-token';
    process.env.AWS_ACCESS_KEY_ID = 'AKIAAMBIENTAMBIENT00';
    process.env.AWS_SECRET_ACCESS_KEY = 'ambient-secret-ambient-secret';
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it('sends the provider’s API key as the bearer token', async () => {
    expect(await authorizationSent(bedrockKey)).toBe(`Bearer ${API_KEY}`);
  });

  it('signs with the provider’s access key, ignoring a bearer token in the environment', async () => {
    const auth = await authorizationSent(bedrockAwsKeys);
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\//);
  });

  it('the chat model uses that client', async () => {
    const m = buildChatModel(bedrockKey, ERGO) as any;
    m.caller.maxRetries = 0;
    let auth = '';
    m.client.config.requestHandler = {
      handle: async (req: { headers: Record<string, string> }) => {
        auth = req.headers.authorization ?? req.headers.Authorization ?? '';
        throw new Error('captured');
      },
    };
    await expect(m.invoke([new HumanMessage('hi')])).rejects.toThrow('captured');
    expect(auth).toBe(`Bearer ${API_KEY}`);
  });
});

describe('per-agent model pinning by provider kind', () => {
  // The org's profile prefers Sonnet; agents pin their own model.
  const profile: LlmProfile = {
    id: 'p',
    name: 'default',
    preferenceOrder: [`anthropic-1/${SONNET}`, `bedrock-1/${ERGO}`],
    capabilityRouting: {},
  };
  const router = () =>
    new CapabilityRouter(new ProviderRegistry([anthropic, bedrockKey]), new CircuitBreaker());
  const resolveFor = (r: CapabilityRouter, model: string | undefined) =>
    r.resolve({ capability: { tools: true }, profile, override: agentModelOverride(model) });

  it.each([
    ['coder on Ergo, reviewer on Sonnet', `bedrock/${ERGO}`, `anthropic/${SONNET}`],
    ['coder on Sonnet, reviewer on Ergo', `anthropic/${SONNET}`, `bedrock/${ERGO}`],
  ])('%s', (_label, coderModel, reviewerModel) => {
    const r = router();
    const coder = resolveFor(r, coderModel);
    const reviewer = resolveFor(r, reviewerModel);
    expect(`${coder.providerId.split('-')[0]}/${coder.modelId}`).toBe(coderModel);
    expect(`${reviewer.providerId.split('-')[0]}/${reviewer.modelId}`).toBe(reviewerModel);
    expect(coder.ref).toBe(`${coder.providerId}/${coder.modelId}`);
  });

  it('an agent without a model follows the profile', () => {
    expect(resolveFor(router(), undefined)).toMatchObject({
      providerId: 'anthropic-1',
      modelId: SONNET,
    });
    expect(resolveFor(router(), 'capability:reasoning')).toMatchObject({
      providerId: 'anthropic-1',
    });
  });

  it('provider-id refs still resolve', () => {
    expect(resolveFor(router(), `bedrock-1/${ERGO}`)).toMatchObject({
      providerId: 'bedrock-1',
      modelId: ERGO,
    });
  });

  it('falls back to the profile when no provider of that kind declares the model', () => {
    expect(resolveFor(router(), 'bedrock/us.amazon.ergo-1.0')).toMatchObject({
      providerId: 'anthropic-1',
    });
    expect(resolveFor(router(), `openai/${ERGO}`)).toMatchObject({ providerId: 'anthropic-1' });
  });

  it('skips a provider of that kind whose circuit is open for the next one declaring the model', () => {
    const r = new CapabilityRouter(
      new ProviderRegistry([anthropic, bedrockKey, bedrockAwsKeys]),
      new CircuitBreaker(),
    );
    for (let i = 0; i < 10; i++) r.recordOutcome('bedrock-1', ERGO, false);
    expect(resolveFor(r, `bedrock/${ERGO}`)).toMatchObject({
      providerId: 'bedrock-2',
      modelId: ERGO,
    });
  });

  it('does not pick Ergo for a step that needs vision', () => {
    const r = router().resolve({
      capability: { vision: true },
      profile,
      override: agentModelOverride(`bedrock/${ERGO}`),
    });
    expect(r).toMatchObject({ providerId: 'anthropic-1', modelId: SONNET });
  });
});
