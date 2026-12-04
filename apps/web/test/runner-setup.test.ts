import { describe, expect, it } from 'vitest';
import { RUNNER_AGENT_IMAGE, runnerAgentCommand, runnerStepState } from '../src/lib/runner-setup';

describe('runnerAgentCommand', () => {
  it('starts the published image against the public URL, with a token placeholder', () => {
    const cmd = runnerAgentCommand({ apiUrl: 'https://mc.example.test', orgSlug: 'acme' });
    expect(cmd).toContain(RUNNER_AGENT_IMAGE);
    expect(RUNNER_AGENT_IMAGE).toBe('ghcr.io/mergecrew/runner-agent:latest');
    expect(cmd).toContain('--api-url https://mc.example.test');
    expect(cmd).toContain('--token mca_acme_<token-from-agent-tokens>');
    expect(cmd).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
  });
});

describe('runnerStepState', () => {
  it('asks a new org to connect its own runner', () => {
    expect(runnerStepState('runner_profile_missing')).toBe('connect');
    expect(runnerStepState('runner_not_trusted')).toBe('connect');
    expect(runnerStepState(null)).toBe('connect');
  });

  it('waits for a self-hosted runner to check in', () => {
    expect(runnerStepState('runner_not_checked_in')).toBe('waiting');
  });

  it('falls back to the reason for anything else', () => {
    expect(runnerStepState('runner_profile_unsupported')).toBe('other');
  });
});
