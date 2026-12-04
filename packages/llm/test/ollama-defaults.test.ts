/**
 * One default local model across the quickstart paths, and profiles the
 * router can read (#891).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CapabilityRouter,
  CircuitBreaker,
  DEFAULT_OLLAMA_MODEL,
  ProviderRegistry,
  capabilitiesFor,
  normalizePreferenceOrder,
} from '../src/index.js';

const ROOT = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

describe('DEFAULT_OLLAMA_MODEL', () => {
  it('is tool-capable, so planner, coder and reviewer steps can run on it', () => {
    const caps = capabilitiesFor(
      { id: 'o', kind: 'ollama', endpoint: 'http://o', models: [] },
      DEFAULT_OLLAMA_MODEL,
    );
    expect(caps.tools).toBe(true);
  });

  it('is the model the compose with-ollama profile pulls', () => {
    const pulls = [...read('docker-compose.full.yml').matchAll(/ollama pull (\S+)/g)].map(
      (m) => m[1],
    );
    expect(pulls).toEqual([DEFAULT_OLLAMA_MODEL]);
  });

  it('is the model pnpm bootstrap configures', () => {
    expect(read('scripts/bootstrap.ts')).toMatch(
      new RegExp(`const OLLAMA_MODEL = '${DEFAULT_OLLAMA_MODEL}';`),
    );
  });

  it('is the only Ollama model the README and quickstart docs tell you to pull', () => {
    for (const doc of [
      'README.md',
      'docs/00-quickstart.md',
      'docs/03-infrastructure/01-overview.md',
      'docs/03-infrastructure/16-self-host-runbook.md',
    ]) {
      for (const m of read(doc).matchAll(/ollama pull ([\w.:-]+)/g)) {
        expect(`${doc}: ${m[1]}`).toBe(`${doc}: ${DEFAULT_OLLAMA_MODEL}`);
      }
    }
  });
});

describe('normalizePreferenceOrder', () => {
  it('keeps "<providerId>/<modelId>" strings', () => {
    expect(normalizePreferenceOrder(['p1/qwen3:4b', 'p2/claude-haiku-5-5'])).toEqual([
      'p1/qwen3:4b',
      'p2/claude-haiku-5-5',
    ]);
  });

  it('converts the { providerId, modelId } objects older bootstrap scripts wrote', () => {
    expect(normalizePreferenceOrder([{ providerId: 'p1', modelId: 'qwen3:4b' }])).toEqual([
      'p1/qwen3:4b',
    ]);
  });

  it('drops anything else', () => {
    expect(normalizePreferenceOrder(null)).toEqual([]);
    expect(normalizePreferenceOrder('p1/qwen3:4b')).toEqual([]);
    expect(
      normalizePreferenceOrder(['no-slash', 3, null, { providerId: 'p1' }, { modelId: 'm' }]),
    ).toEqual([]);
  });

  it('a bootstrap-shaped profile resolves to the local model for a tool-using step', () => {
    const registry = new ProviderRegistry([
      {
        id: 'local',
        kind: 'ollama',
        endpoint: 'http://ollama:11434',
        models: [DEFAULT_OLLAMA_MODEL],
      },
    ]);
    const router = new CapabilityRouter(registry, new CircuitBreaker());
    for (const stored of [
      [`local/${DEFAULT_OLLAMA_MODEL}`],
      [{ providerId: 'local', modelId: DEFAULT_OLLAMA_MODEL }],
    ]) {
      const r = router.resolve({
        capability: { tools: true },
        profile: {
          id: 'd',
          name: 'default',
          preferenceOrder: normalizePreferenceOrder(stored),
          capabilityRouting: {},
        },
        agentKind: 'Planner',
      });
      expect(r).toMatchObject({ providerId: 'local', modelId: DEFAULT_OLLAMA_MODEL });
    }
  });
});
