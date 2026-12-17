import { ValidationError } from '@mergecrew/domain';
import { chat } from '@mergecrew/llm';
import { LlmService } from './llm.service';

jest.mock('@mergecrew/llm', () => ({ ...jest.requireActual('@mergecrew/llm'), chat: jest.fn() }));

const ORG_ID = '00000000-0000-0000-0000-0000000000a1';
// Public IP literals: vetted without a DNS lookup.
const ENDPOINT = 'https://1.1.1.1/v1';
const OTHER_ENDPOINT = 'https://8.8.8.8/v1';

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
  const crypto = {
    encrypt: (v: string) => new TextEncoder().encode(v),
    decrypt: (b: Uint8Array) => new TextDecoder().decode(b),
  } as any;
  const svc = new LlmService(prisma, tenant, crypto);
  return { svc, providers };
}

describe('OpenAI provider endpoint (#1098)', () => {
  const prev = { ...process.env };
  beforeAll(() => {
    process.env.MERGECREW_ALLOW_PRIVATE_EGRESS = '0';
    delete process.env.MERGECREW_PRIVATE_EGRESS_ALLOW_HOSTS;
  });
  afterAll(() => {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  });

  it('stores a public endpoint, trimmed', async () => {
    const { svc } = makeService();
    const p = await svc.createProvider({
      kind: 'openai',
      label: 'o',
      apiKey: 'sk-x',
      endpoint: ` ${ENDPOINT} `,
    });
    expect(p.endpoint).toBe(ENDPOINT);
  });

  it.each([undefined, '', '   '])(
    'stores no endpoint (api.openai.com) for %p',
    async (endpoint) => {
      const { svc } = makeService();
      const p = await svc.createProvider({ kind: 'openai', label: 'o', apiKey: 'sk-x', endpoint });
      expect(p.endpoint).toBeNull();
    },
  );

  it.each([
    'not a url',
    'ftp://1.1.1.1/v1',
    'https://user:pass@1.1.1.1/v1',
    'http://169.254.169.254/v1',
    'http://10.0.0.1:8000/v1',
    'http://127.0.0.1:8000/v1',
    'http://localhost:8000/v1',
  ])('refuses %s like an Ollama endpoint, and saves nothing', async (endpoint) => {
    const { svc, providers } = makeService();
    const err = await svc
      .createProvider({ kind: 'openai', label: 'o', apiKey: 'sk-x', endpoint })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toMatch(/Endpoint is not allowed/);
    expect(providers.size).toBe(0);
  });

  it('vets the endpoint on update', async () => {
    const { svc, providers } = makeService();
    const p = await svc.createProvider({ kind: 'openai', label: 'o', apiKey: 'sk-x' });
    await expect(
      svc.updateProvider(p.id, { endpoint: 'http://169.254.169.254/v1', apiKey: 'sk-y' }),
    ).rejects.toThrow(/Endpoint is not allowed/);
    expect(providers.get(p.id).endpoint).toBeNull();
  });

  it('needs the key again to move a stored key to another endpoint', async () => {
    const { svc, providers } = makeService();
    const p = await svc.createProvider({
      kind: 'openai',
      label: 'o',
      apiKey: 'sk-x',
      endpoint: ENDPOINT,
    });
    for (const endpoint of [OTHER_ENDPOINT, null, '']) {
      await expect(svc.updateProvider(p.id, { endpoint })).rejects.toThrow(/API key again/);
    }
    expect(providers.get(p.id).endpoint).toBe(ENDPOINT);

    // Unchanged endpoint (the edit form always sends it): no key needed.
    await svc.updateProvider(p.id, { label: 'renamed', endpoint: ENDPOINT });
    const moved = await svc.updateProvider(p.id, { endpoint: OTHER_ENDPOINT, apiKey: 'sk-y' });
    expect(moved.endpoint).toBe(OTHER_ENDPOINT);
    expect(new TextDecoder().decode(providers.get(p.id).credentialCiphertext)).toBe('sk-y');
  });

  it('lets a provider without a stored key change its endpoint', async () => {
    const { svc } = makeService();
    const p = await svc.createProvider({ kind: 'openai', label: 'o' });
    const updated = await svc.updateProvider(p.id, { endpoint: ENDPOINT });
    expect(updated.endpoint).toBe(ENDPOINT);
  });

  describe('test call errors', () => {
    const chatMock = chat as jest.MockedFunction<typeof chat>;
    afterEach(() => chatMock.mockReset());

    it("doesn't echo what a custom endpoint answered", async () => {
      const { svc } = makeService();
      const p = await svc.createProvider({
        kind: 'openai',
        label: 'o',
        apiKey: 'sk-x',
        endpoint: ENDPOINT,
      });
      chatMock.mockRejectedValue(new Error('404 <html>internal admin console</html>'));
      expect(await svc.testProvider(p.id)).toEqual({
        ok: false,
        error: 'Request to the OpenAI endpoint failed.',
      });
    });

    it('keeps the SDK message on the default endpoint', async () => {
      const { svc } = makeService();
      const p = await svc.createProvider({ kind: 'openai', label: 'o', apiKey: 'sk-x' });
      chatMock.mockRejectedValue(new Error('401 Incorrect API key provided'));
      expect(await svc.testProvider(p.id)).toEqual({
        ok: false,
        error: '401 Incorrect API key provided',
      });
    });

    it('explains an endpoint without a key', async () => {
      const { svc } = makeService();
      const p = await svc.createProvider({ kind: 'openai', label: 'o', endpoint: ENDPOINT });
      chatMock.mockImplementation(jest.requireActual('@mergecrew/llm').chat);
      const r = await svc.testProvider(p.id);
      expect(r).toEqual({ ok: false, error: expect.stringMatching(/endpoint but no API key/) });
    });
  });
});
