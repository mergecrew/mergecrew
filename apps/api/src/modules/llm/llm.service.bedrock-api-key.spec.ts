import { ValidationError } from '@mergecrew/domain';
import { decodeBedrockCredential } from '@mergecrew/llm';
import { LlmService } from './llm.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';
const API_KEY = 'ABSKQmVkcm9ja0FQSUtleS10ZXN0LWtleS1mb3ItdW5pdC10ZXN0cw==';

function makeService() {
  const providers = new Map<string, any>();
  let n = 0;
  const tx = {
    llmProvider: {
      create: async ({ data }: any) => {
        const row = { id: `prov-${++n}`, createdAt: new Date(), ...data };
        providers.set(row.id, row);
        return row;
      },
      findFirst: async ({ where }: any) => providers.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const row = { ...providers.get(where.id), ...data };
        providers.set(where.id, row);
        return row;
      },
    },
    llmProfile: { count: async () => 1, create: async ({ data }: any) => data },
  };
  const prisma = {
    withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx),
  } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  const crypto = { encrypt: (v: string) => new TextEncoder().encode(v) } as any;
  const svc = new LlmService(prisma, tenant, crypto);
  const stored = (id: string) =>
    decodeBedrockCredential(new TextDecoder().decode(providers.get(id).credentialCiphertext));
  return { svc, providers, stored };
}

describe('Bedrock providers with a Bedrock API key', () => {
  it('stores the API key with its region and seeds Ergo among the models', async () => {
    const { svc, stored } = makeService();
    const p = await svc.createProvider({
      kind: 'bedrock',
      label: 'b',
      apiKey: API_KEY,
      awsRegion: 'us-west-2',
    });
    expect(stored(p.id)).toEqual({ region: 'us-west-2', apiKey: API_KEY });
    expect(p.hasCredential).toBe(true);
    expect((p.capabilityOverrides as any).models).toContain('global.amazon.ergo-1.0');
  });

  it('requires a region with the API key', async () => {
    const { svc, providers } = makeService();
    await expect(
      svc.createProvider({ kind: 'bedrock', label: 'b', apiKey: API_KEY }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(providers.size).toBe(0);
  });

  it('refuses an API key together with AWS access keys', async () => {
    const { svc } = makeService();
    await expect(
      svc.createProvider({
        kind: 'bedrock',
        label: 'b',
        apiKey: API_KEY,
        awsAccessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        awsSecretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        awsRegion: 'us-west-2',
      }),
    ).rejects.toThrow(/either a Bedrock API key or AWS access keys/);
  });

  it('switches a provider from AWS access keys to an API key on update', async () => {
    const { svc, stored } = makeService();
    const p = await svc.createProvider({
      kind: 'bedrock',
      label: 'b',
      awsAccessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      awsSecretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      awsRegion: 'us-east-1',
    });
    expect(stored(p.id)?.credentials?.accessKeyId).toBe('AKIAIOSFODNN7EXAMPLE');
    await svc.updateProvider(p.id, { apiKey: API_KEY, awsRegion: 'us-west-2' });
    expect(stored(p.id)).toEqual({ region: 'us-west-2', apiKey: API_KEY });
  });
});
