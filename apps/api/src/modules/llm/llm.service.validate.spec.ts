import { ValidationError } from '@mergecrew/domain';
import { LlmService } from './llm.service';

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';

function makeService() {
  const providers = new Map<string, any>();
  const profiles = new Map<string, any>();
  let n = 0;
  const tx = {
    llmProvider: {
      create: async ({ data }: any) => {
        const row = { id: `prov-${++n}`, ...data };
        providers.set(row.id, row);
        return row;
      },
      deleteMany: async ({ where }: any) => ({ count: providers.delete(where.id) ? 1 : 0 }),
    },
    llmProfile: {
      count: async () => profiles.size,
      create: async ({ data }: any) => {
        const row = { id: `prof-${++n}`, ...data };
        profiles.set(row.id, row);
        return row;
      },
      deleteMany: async ({ where }: any) => ({ count: profiles.delete(where.id) ? 1 : 0 }),
    },
  };
  const prisma = {
    withTenant: async (_id: string, fn: (db: any) => Promise<unknown>) => fn(tx),
  } as any;
  const tenant = { require: () => ({ organizationId: ORG_ID }) } as any;
  const crypto = { encrypt: (v: string) => new TextEncoder().encode(v) } as any;
  const svc = new LlmService(prisma, tenant, crypto);
  return { svc, providers, profiles };
}

describe('LlmService.createProvider validate (#871)', () => {
  it('keeps the provider and its default profile when the test call succeeds', async () => {
    const { svc, providers, profiles } = makeService();
    const test = jest
      .spyOn(svc, 'testProvider')
      .mockResolvedValue({ ok: true, modelId: 'm', latencyMs: 10, reply: 'pong' });
    await svc.createProvider({
      kind: 'anthropic',
      label: 'a',
      apiKey: 'sk-ant-good',
      validate: true,
    });
    expect(test).toHaveBeenCalledTimes(1);
    // Probes with the kind's cheap model, not the first (largest) default.
    expect(test.mock.calls[0]![1]).toEqual({ modelId: 'claude-haiku-5-5' });
    expect(providers.size).toBe(1);
    expect(profiles.size).toBe(1);
  });

  it('saves nothing and explains why when the test call fails', async () => {
    const { svc, providers, profiles } = makeService();
    jest.spyOn(svc, 'testProvider').mockResolvedValue({ ok: false, error: 'invalid x-api-key' });
    const err = await svc
      .createProvider({ kind: 'anthropic', label: 'a', apiKey: 'sk-ant-bad', validate: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toMatch(/didn't accept a test call: invalid x-api-key/);
    expect(providers.size).toBe(0);
    expect(profiles.size).toBe(0);
  });

  it('does not probe unless asked', async () => {
    const { svc, providers } = makeService();
    const test = jest.spyOn(svc, 'testProvider');
    await svc.createProvider({ kind: 'openai', label: 'o', apiKey: 'sk-x' });
    expect(test).not.toHaveBeenCalled();
    expect(providers.size).toBe(1);
  });
});
