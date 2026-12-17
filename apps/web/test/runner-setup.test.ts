import { describe, expect, it } from 'vitest';
import {
  RUNNER_AGENT_IMAGE,
  RUNNER_AGENT_WORKSPACE,
  runnerAgentCommand,
  runnerStepState,
} from '../src/lib/runner-setup';
import { pickPublicApiBaseUrl } from '../src/lib/public-url';

describe('runnerAgentCommand', () => {
  it('starts the published image against the public URL, with a token placeholder', () => {
    const cmd = runnerAgentCommand({ apiUrl: 'https://mc.example.test', orgSlug: 'acme' });
    expect(cmd).toContain(RUNNER_AGENT_IMAGE);
    expect(RUNNER_AGENT_IMAGE).toBe('ghcr.io/mergecrew/runner-agent:latest');
    expect(cmd).toContain('--api-url https://mc.example.test');
    expect(cmd).toContain('--token mca_acme_<token-from-agent-tokens>');
    expect(cmd).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
  });

  it('mounts the workspace at the same path and owns it for the image user', () => {
    const cmd = runnerAgentCommand({ apiUrl: 'https://mc.example.test', orgSlug: 'acme' });
    const lines = cmd.split('\n');
    expect(lines[0]).toBe(`sudo install -d -o 1000 -g 1000 ${RUNNER_AGENT_WORKSPACE}`);
    expect(cmd).toContain(`-v ${RUNNER_AGENT_WORKSPACE}:${RUNNER_AGENT_WORKSPACE}`);
    expect(RUNNER_AGENT_WORKSPACE).toBe('/var/lib/mergecrew-runner');
  });

  it("adds the Docker socket's group instead of running as root", () => {
    const cmd = runnerAgentCommand({ apiUrl: 'https://mc.example.test', orgSlug: 'acme' });
    expect(cmd).toContain('--group-add "$(stat -c %g /var/run/docker.sock)"');
    expect(cmd).not.toMatch(/--user\s+(root|0)\b/);
  });

  it('fills in a real token and name when given', () => {
    const cmd = runnerAgentCommand({
      apiUrl: 'https://api.example.test',
      orgSlug: 'acme',
      name: 'box-1',
      token: 'mca_acme_SECRET',
    });
    expect(cmd).toContain('--token mca_acme_SECRET');
    expect(cmd).toContain('--name box-1');
    expect(cmd).not.toContain('<token-from-agent-tokens>');
  });

  it('is a valid shell continuation: every docker run line but the last ends in a backslash', () => {
    const lines = runnerAgentCommand({ apiUrl: 'https://x.test', orgSlug: 'a' })
      .split('\n')
      .slice(1);
    lines.slice(0, -1).forEach((l) => expect(l.endsWith(' \\')).toBe(true));
    expect(lines.at(-1)!.endsWith('\\')).toBe(false);
  });
});

describe('pickPublicApiBaseUrl', () => {
  it('prefers the configured public API URL over the request host', () => {
    expect(
      pickPublicApiBaseUrl({
        env: { MERGECREW_PUBLIC_API_BASE_URL: 'https://api.example.test/' },
        host: 'app.example.test',
        proto: 'https',
      }),
    ).toBe('https://api.example.test');
  });

  it('falls back to the loaded host (single-host setup routes /v1/ to the API)', () => {
    expect(pickPublicApiBaseUrl({ env: {}, host: 'mc.example.test', proto: 'http' })).toBe(
      'http://mc.example.test',
    );
    expect(pickPublicApiBaseUrl({ env: {}, host: 'mc.example.test' })).toBe(
      'https://mc.example.test',
    );
  });

  it('uses WEB_BASE_URL, then a placeholder, outside a request', () => {
    expect(pickPublicApiBaseUrl({ env: { WEB_BASE_URL: 'https://w.test' } })).toBe(
      'https://w.test',
    );
    expect(pickPublicApiBaseUrl({ env: {} })).toBe('<your-mergecrew-host>');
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
    expect(runnerStepState('runner_offline')).toBe('waiting');
  });

  it('falls back to the reason for anything else', () => {
    expect(runnerStepState('runner_profile_unsupported')).toBe('other');
  });
});
