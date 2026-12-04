import { describe, expect, it } from 'vitest';
import {
  normalizeSlug,
  normalizeSlugDraft,
  RESERVED_ORG_SLUGS,
  SLUG_MAX_LENGTH,
  slugProblem,
} from '../src/slugs.js';

describe('normalizeSlug', () => {
  it('lowercases, strips accents and collapses separators', () => {
    expect(normalizeSlug('Cafés & Co.')).toBe('cafes-co');
    expect(normalizeSlug('  Acme   Billing  ')).toBe('acme-billing');
  });

  it('trims leading and trailing dashes', () => {
    expect(normalizeSlug('--acme--')).toBe('acme');
    expect(normalizeSlug('acme-')).toBe('acme');
  });

  it('caps the length without leaving a trailing dash', () => {
    const long = `${'a'.repeat(SLUG_MAX_LENGTH - 1)}-bbbb`;
    const out = normalizeSlug(long);
    expect(out.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(out.endsWith('-')).toBe(false);
  });
});

describe('normalizeSlugDraft', () => {
  it('keeps a trailing dash so the user can keep typing', () => {
    let typed = '';
    for (const ch of 'acme-billing') typed = normalizeSlugDraft(typed + ch);
    expect(typed).toBe('acme-billing');
  });

  it('still drops leading dashes and invalid characters', () => {
    expect(normalizeSlugDraft('-Acme Bill')).toBe('acme-bill');
    expect(normalizeSlugDraft('acme--')).toBe('acme-');
  });
});

describe('slugProblem', () => {
  it('accepts a normal slug', () => {
    expect(slugProblem('org', 'acme-billing')).toBeNull();
    expect(slugProblem('project', 'web-app-2')).toBeNull();
  });

  it('rejects empty, malformed and over-long slugs', () => {
    expect(slugProblem('org', '')).toMatch(/enter an organization slug/i);
    expect(slugProblem('project', 'acme-')).toMatch(/single dashes/);
    expect(slugProblem('project', 'a--b')).toMatch(/single dashes/);
    expect(slugProblem('org', 'a'.repeat(SLUG_MAX_LENGTH + 1))).toMatch(/characters or fewer/);
  });

  it('rejects reserved slugs', () => {
    expect(slugProblem('org', 'new')).toMatch(/reserved/);
    expect(slugProblem('project', 'new')).toMatch(/reserved/);
    for (const s of RESERVED_ORG_SLUGS) expect(slugProblem('org', s)).not.toBeNull();
  });

  it('only reserves route names per kind', () => {
    expect(slugProblem('project', 'settings')).toBeNull();
    expect(slugProblem('org', 'settings')).not.toBeNull();
  });
});
