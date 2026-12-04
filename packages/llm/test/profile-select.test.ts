import { describe, expect, it } from 'vitest';
import {
  CapabilityRouter,
  CircuitBreaker,
  ProviderRegistry,
  llmProfileFromRow,
  modelCapabilityOverrides,
  providerConfigFromRow,
  selectDefaultProfile,
} from '../src/index.js';

const row = (id: string, name: string, createdAt: string) => ({
  id,
  name,
  createdAt: new Date(createdAt),
  preferenceOrder: [] as unknown,
  capabilityRouting: {} as unknown,
});

describe('selectDefaultProfile', () => {
  const older = row('b', 'fast', '2026-01-01T00:00:00Z');
  const seeded = row('c', 'default', '2026-02-01T00:00:00Z');
  const newer = row('a', 'cheap', '2026-03-01T00:00:00Z');

  it('uses the profile the org points at', () => {
    expect(selectDefaultProfile([older, seeded, newer], 'a')).toBe(newer);
  });

  it('falls back to the profile named default when the pointer is unset or stale', () => {
    expect(selectDefaultProfile([newer, older, seeded], null)?.id).toBe('c');
    expect(selectDefaultProfile([newer, older, seeded], 'gone')?.id).toBe('c');
  });

  it('otherwise takes the oldest, whatever order the rows came in', () => {
    expect(selectDefaultProfile([newer, older])?.id).toBe('b');
    expect(selectDefaultProfile([older, newer])?.id).toBe('b');
    const tieA = row('a', 'x', '2026-01-01T00:00:00Z');
    const tieB = row('b', 'y', '2026-01-01T00:00:00Z');
    expect(selectDefaultProfile([tieB, tieA])?.id).toBe('a');
  });

  it('is undefined without profiles', () => {
    expect(selectDefaultProfile([], 'a')).toBeUndefined();
  });
});

describe('provider model lists and capability overrides at run time', () => {
  it('keeps per-model capabilities and drops the models list and malformed entries', () => {
    expect(
      modelCapabilityOverrides({
        models: ['m1'],
        m1: { tools: true, longContext: 32_000 },
        m2: 'yes',
        m3: [],
      }),
    ).toEqual({ m1: { tools: true, longContext: 32_000 } });
    expect(modelCapabilityOverrides({ models: ['m1'] })).toBeUndefined();
    expect(modelCapabilityOverrides(null)).toBeUndefined();
  });

  it('routes only to models the provider declares, with their declared capabilities', () => {
    const cfg = providerConfigFromRow(
      {
        id: 'prov',
        kind: 'ollama',
        endpoint: 'http://localhost:11434',
        credentialCiphertext: null,
        // `custom-model` isn't in the catalog: its declared capabilities
        // are what make it usable for an agent that needs vision.
        capabilityOverrides: {
          models: ['custom-model'],
          'custom-model': { tools: true, vision: true, longContext: 200_000 },
        },
      },
      (b: string) => b,
    );
    expect(cfg.models).toEqual(['custom-model']);
    const router = new CapabilityRouter(new ProviderRegistry([cfg]), new CircuitBreaker());
    const profile = llmProfileFromRow({
      ...row('p', 'default', '2026-01-01T00:00:00Z'),
      preferenceOrder: ['prov/undeclared-model', 'prov/custom-model'],
    });
    expect(router.resolve({ capability: { tools: true, vision: true }, profile })).toMatchObject({
      providerId: 'prov',
      modelId: 'custom-model',
    });
  });
});
