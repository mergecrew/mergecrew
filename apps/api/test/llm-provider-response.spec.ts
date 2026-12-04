jest.mock('@mergecrew/db', () => ({
  withTenant: jest.fn(),
  withSystem: jest.fn(),
  getPrisma: jest.fn(),
  effectiveBaseBranch: jest.fn(),
}));
jest.mock('@mergecrew/adapters-vcs', () => ({
  GitHubProvider: jest.fn(),
  getGitHubAppCredentials: jest.fn(),
}));

import { LlmService } from '../src/modules/llm/llm.service';
import type { CryptoService } from '../src/common/crypto.service';
import { ORG_A, fakePrisma, fakeTenant } from './helpers';

/**
 * Provider responses never carry the stored credential, encrypted or not:
 * create, update and list all return the same projection.
 */
const crypto = {
  encrypt: (s: string) => new Uint8Array(Buffer.from(`enc:${s}`)),
  decrypt: (s: string) => s,
} as unknown as CryptoService;

function secretKeys(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
    ...(/ciphertext|apikey|secret/i.test(k) ? [k] : []),
    ...secretKeys(v),
  ]);
}

describe('LLM provider responses', () => {
  const setup = () => {
    const rows: Array<Record<string, any>> = [];
    const tx = {
      llmProvider: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 'prov-a', createdAt: new Date(), ...data };
          rows.push(row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
        findMany: jest.fn(async () => rows),
        update: jest.fn(async ({ where, data }: any) =>
          Object.assign(rows.find((r) => r.id === where.id)!, data),
        ),
      },
      llmProfile: {
        count: jest.fn(async () => 1),
        create: jest.fn(async ({ data }: any) => data),
      },
    };
    return new LlmService(
      fakePrisma(tx),
      fakeTenant({ organizationId: ORG_A, role: 'admin' }),
      crypto,
    );
  };

  it('create, update and list never include the credential', async () => {
    const svc = setup();
    const created = await svc.createProvider({
      kind: 'anthropic',
      label: 'Anthropic',
      apiKey: 'sk-test-1',
    });
    expect(secretKeys(created)).toEqual([]);
    expect(created).toMatchObject({ id: 'prov-a', kind: 'anthropic', hasCredential: true });

    const updated = await svc.updateProvider('prov-a', { label: 'Renamed', apiKey: 'sk-test-2' });
    expect(secretKeys(updated)).toEqual([]);
    expect(updated).toMatchObject({ label: 'Renamed', hasCredential: true });

    const cleared = await svc.updateProvider('prov-a', { apiKey: null });
    expect(cleared).toMatchObject({ hasCredential: false });

    const listed = await svc.listProviders();
    expect(secretKeys(listed)).toEqual([]);
    expect(JSON.stringify([created, updated, listed])).not.toContain('enc:');
  });
});
