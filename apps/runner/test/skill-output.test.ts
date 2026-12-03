import { describe, expect, it } from 'vitest';
import { skillOutput } from '../src/skill-output.js';

describe('skillOutput', () => {
  it('unwraps the executor result so the commit branch is visible', () => {
    const recorded = { brief: 'commit 95da756 x', output: { sha: '95da756', branch: 'mergecrew/run-1', message: 'x' } };
    expect(skillOutput<{ branch?: string }>(recorded)?.branch).toBe('mergecrew/run-1');
  });

  it('passes error results and bare values through', () => {
    expect(skillOutput({ error: 'boom' })).toEqual({ error: 'boom' });
    expect(skillOutput(null)).toBeNull();
    expect(skillOutput({ brief: 'b', output: undefined })).toBeNull();
  });
});
