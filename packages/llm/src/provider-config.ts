import type { ModelCapability, ProviderKind } from '@mergecrew/domain';
import type { AwsProviderCredentials, ProviderConfig } from './models.js';

/**
 * Stored-credential encoding for LLM providers.
 *
 * `llm_providers.credential_ciphertext` holds one envelope-encrypted
 * string (see the KMS helpers in the API / runner):
 *
 *  - anthropic / openai / ollama: the raw API key.
 *  - bedrock: a JSON document `{ v: 1, type: 'aws-static', accessKeyId,
 *    secretAccessKey, sessionToken?, region }`, or `{ v: 1, type:
 *    'bedrock-api-key', apiKey, region }` for a Bedrock API key (sent as
 *    a bearer token instead of SigV4). Region lives inside the
 *    blob so there is a single source of truth per provider and no
 *    fallback to the deployment's `AWS_REGION`.
 *
 * Rows from before per-provider Bedrock credentials existed carry either
 * nothing or an unused "API key" string; they decode to no credentials
 * and the provider fails closed until an admin re-enters them.
 */

export interface BedrockCredentialInput {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** A Bedrock API key; replaces the access key pair when given. */
  apiKey?: string;
  region: string;
}

interface BedrockCredentialBlob extends Omit<BedrockCredentialInput, 'apiKey'> {
  v: 1;
  type: 'aws-static';
}

interface BedrockApiKeyBlob {
  v: 1;
  type: 'bedrock-api-key';
  apiKey: string;
  region: string;
}

/** What a stored Bedrock credential decodes to: AWS keys or a Bedrock API key. */
export type DecodedBedrockCredential =
  | { region: string; credentials: AwsProviderCredentials; apiKey?: undefined }
  | { region: string; apiKey: string; credentials?: undefined };

const AWS_REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const AWS_ACCESS_KEY_ID_RE = /^[A-Z0-9]{16,128}$/;

export function isValidAwsRegion(region: string): boolean {
  return AWS_REGION_RE.test(region);
}

/**
 * Bedrock API keys are opaque bearer tokens: long-term keys are base64
 * (`ABSK…`), short-term ones a `bedrock-api-key-` prefixed presigned URL
 * encoding, so only the shape is checked.
 */
function isValidBedrockApiKey(key: string): boolean {
  return key.length >= 20 && key.length <= 8192 && /^[A-Za-z0-9+/=_.:%&?-]+$/.test(key);
}

/**
 * Validate and serialise Bedrock credentials for encryption. Throws a
 * plain `Error` with a user-displayable message on invalid input.
 */
export function encodeBedrockCredential(input: Partial<BedrockCredentialInput>): string {
  const accessKeyId = (input.accessKeyId ?? '').trim();
  const secretAccessKey = (input.secretAccessKey ?? '').trim();
  const region = (input.region ?? '').trim();
  const sessionToken = (input.sessionToken ?? '').trim();
  const apiKey = (input.apiKey ?? '').trim();
  if (apiKey) {
    if (accessKeyId || secretAccessKey || sessionToken) {
      throw new Error('Give either a Bedrock API key or AWS access keys, not both.');
    }
    if (!region) throw new Error('Bedrock providers require a region.');
    if (!isValidAwsRegion(region)) throw new Error('AWS region is not valid (e.g. us-east-1).');
    if (!isValidBedrockApiKey(apiKey)) throw new Error('Bedrock API key is not valid.');
    const blob: BedrockApiKeyBlob = { v: 1, type: 'bedrock-api-key', apiKey, region };
    return JSON.stringify(blob);
  }
  if (!accessKeyId || !secretAccessKey || !region) {
    throw new Error(
      'Bedrock providers require a region and either a Bedrock API key or an AWS access key ID and secret access key.',
    );
  }
  if (!AWS_ACCESS_KEY_ID_RE.test(accessKeyId)) throw new Error('AWS access key ID is not valid.');
  if (secretAccessKey.length < 16 || secretAccessKey.length > 256 || /\s/.test(secretAccessKey)) {
    throw new Error('AWS secret access key is not valid.');
  }
  if (!isValidAwsRegion(region)) throw new Error('AWS region is not valid (e.g. us-east-1).');
  if (sessionToken.length > 4096) throw new Error('AWS session token is not valid.');
  const blob: BedrockCredentialBlob = {
    v: 1,
    type: 'aws-static',
    accessKeyId,
    secretAccessKey,
    region,
    ...(sessionToken ? { sessionToken } : {}),
  };
  return JSON.stringify(blob);
}

/** Decode a decrypted Bedrock credential; returns null when absent or malformed. */
export function decodeBedrockCredential(
  plaintext: string | null | undefined,
): DecodedBedrockCredential | null {
  if (!plaintext) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return null;
  }
  const k = parsed as Partial<BedrockApiKeyBlob> | null;
  if (k?.type === 'bedrock-api-key') {
    if (
      typeof k.apiKey !== 'string' ||
      !k.apiKey ||
      typeof k.region !== 'string' ||
      !isValidAwsRegion(k.region)
    ) {
      return null;
    }
    return { region: k.region, apiKey: k.apiKey };
  }
  const b = parsed as Partial<BedrockCredentialBlob> | null;
  if (
    !b ||
    b.type !== 'aws-static' ||
    typeof b.accessKeyId !== 'string' ||
    typeof b.secretAccessKey !== 'string' ||
    typeof b.region !== 'string' ||
    !b.accessKeyId ||
    !b.secretAccessKey ||
    !isValidAwsRegion(b.region)
  ) {
    return null;
  }
  return {
    region: b.region,
    credentials: {
      accessKeyId: b.accessKeyId,
      secretAccessKey: b.secretAccessKey,
      ...(typeof b.sessionToken === 'string' && b.sessionToken ? { sessionToken: b.sessionToken } : {}),
    },
  };
}

/**
 * Per-model capability declarations from a stored `capability_overrides`
 * value, e.g. `{ "models": ["my-model"], "my-model": { "tools": true } }`.
 * The `models` list and anything that isn't a capability object are left
 * out. Undefined when there are none.
 */
export function modelCapabilityOverrides(
  raw: unknown,
): Record<string, ModelCapability> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, ModelCapability> = {};
  for (const [modelId, cap] of Object.entries(raw as Record<string, unknown>)) {
    if (modelId === 'models') continue;
    if (cap && typeof cap === 'object' && !Array.isArray(cap))
      out[modelId] = cap as ModelCapability;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface LlmProviderRowLike<B> {
  id: string;
  kind: string;
  endpoint: string | null;
  credentialCiphertext: B | null;
  capabilityOverrides: unknown;
}

/**
 * Build a `ProviderConfig` from a stored `llm_providers` row. Shared by
 * the API (test/probe), the runner and the eval runner so they all
 * decode credentials the same way — in particular so none of them
 * substitutes deployment-level AWS settings for a tenant's Bedrock
 * provider. The model list (`capability_overrides.models`) and any
 * per-model capability declarations come along, so the router sees the
 * same models and capabilities the settings page shows.
 */
export function providerConfigFromRow<B>(
  row: LlmProviderRowLike<B>,
  decrypt: (blob: B) => string,
): ProviderConfig {
  const overrides = (row.capabilityOverrides ?? null) as Record<string, unknown> | null;
  const models = Array.isArray(overrides?.models) ? (overrides!.models as unknown[]).filter((m): m is string => typeof m === 'string') : [];
  const base: ProviderConfig = {
    id: row.id,
    kind: row.kind as ProviderKind,
    endpoint: row.endpoint ?? undefined,
    models,
    capabilityOverrides: modelCapabilityOverrides(overrides),
  };
  const plaintext = row.credentialCiphertext ? decrypt(row.credentialCiphertext) : undefined;
  if (row.kind === 'bedrock') {
    const aws = decodeBedrockCredential(plaintext);
    if (aws) {
      base.awsRegion = aws.region;
      if (aws.apiKey !== undefined) base.awsBearerToken = aws.apiKey;
      else base.awsCredentials = aws.credentials;
    }
    return base;
  }
  if (plaintext) base.apiKey = plaintext;
  return base;
}
