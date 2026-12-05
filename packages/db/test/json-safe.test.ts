import { describe, expect, it } from 'vitest';
import { withoutNul } from '../src/json-safe.js';

describe('withoutNul', () => {
  it('replaces NUL in strings, nested values and keys', () => {
    const v = {
      stdout: 'a\u0000b',
      list: ['ok', 'x\u0000'],
      ['k\u0000']: { deep: '\u0000' },
      n: 1,
    };
    expect(withoutNul(v)).toEqual({
      stdout: 'a�b',
      list: ['ok', 'x�'],
      ['k�']: { deep: '�' },
      n: 1,
    });
    expect(JSON.stringify(withoutNul(v))).not.toContain('\\u0000');
  });

  it('returns the same value when there is nothing to replace', () => {
    const v = { a: 'plain', b: [1, 'two', null], c: { d: true } };
    expect(withoutNul(v)).toBe(v);
    expect(withoutNul('text')).toBe('text');
    expect(withoutNul(null)).toBeNull();
  });

  it('leaves non-plain objects alone and does not mutate the input', () => {
    const date = new Date(0);
    const v = { when: date, s: 'a\u0000' };
    const out = withoutNul(v);
    expect(out.when).toBe(date);
    expect(v.s).toBe('a\u0000');
  });
});
