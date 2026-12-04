import { describe, expect, it, vi } from 'vitest';
import {
  credentialApiBaseUrl,
  stepCredentialClient,
  stepCredentialClientFor,
  usesBrokeredSecrets,
} from '../src/step-credentials.js';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('step credential client', () => {
  it('fetches the step secrets once, with the step credential as bearer', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { llmProviders: { p1: 'sk-1' }, projectSecrets: { TRACKER_TOKEN: 't' } }),
    );
    const c = stepCredentialClient({
      baseUrl: 'http://api:4000',
      stepId: 'step-1',
      credential: 'mcs1.a.b',
      fetchImpl: fetchImpl as any,
    });
    const a = await c.secrets();
    const b = await c.secrets();
    expect(a).toEqual({
      llmProviders: { p1: 'sk-1' },
      projectSecrets: { TRACKER_TOKEN: 't' },
      githubActionsToken: undefined,
    });
    expect(b).toBe(a);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect(url).toBe('http://api:4000/v1/runner/steps/step-1/credentials');
    expect(init.headers.authorization).toBe('Bearer mcs1.a.b');
    expect(init.redirect).toBe('error');
  });

  it('mints installation tokens through the API and surfaces refusals', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { token: 'ghs_x' }))
      .mockResolvedValueOnce(jsonResponse(403, { code: 'REPO_SCOPE_REQUIRED' }));
    const c = stepCredentialClient({
      baseUrl: 'http://api:4000/',
      stepId: 's',
      credential: 'mcs1.a.b',
      fetchImpl,
    });
    await expect(
      c.mintInstallationToken({
        installationId: '1',
        repositoryIds: [2],
        permissions: { contents: 'read' },
      }),
    ).resolves.toBe('ghs_x');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      installationId: '1',
      repositoryIds: [2],
      permissions: { contents: 'read' },
    });
    await expect(c.mintInstallationToken({ installationId: '1' })).rejects.toThrow(
      /HTTP 403 REPO_SCOPE_REQUIRED/,
    );
  });

  it('asks the API to dispatch the dev deploy, sending the SHA only when it is a commit hash', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { correlationInputSent: false }))
      .mockResolvedValueOnce(jsonResponse(200, { correlationInputSent: true }))
      .mockResolvedValueOnce(jsonResponse(403, { code: 'BRANCH_NOT_A_CHANGESET' }));
    const c = stepCredentialClient({
      baseUrl: 'http://api:4000',
      stepId: 's',
      credential: 'mcs1.a.b',
      fetchImpl,
    });
    const sha = 'b'.repeat(40);
    await expect(
      c.dispatchDeployWorkflow({ branch: 'mergecrew/x', sha, correlationId: 'c1' }),
    ).resolves.toEqual({ correlationInputSent: false });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://api:4000/v1/runner/steps/s/deploy-dispatch');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      branch: 'mergecrew/x',
      sha,
      correlationId: 'c1',
    });
    await c.dispatchDeployWorkflow({
      branch: 'mergecrew/x',
      sha: 'mergecrew/x',
      correlationId: 'c2',
    });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({
      branch: 'mergecrew/x',
      correlationId: 'c2',
    });
    await expect(
      c.dispatchDeployWorkflow({ branch: 'other', correlationId: 'c3' }),
    ).rejects.toThrow(/HTTP 403 BRANCH_NOT_A_CHANGESET/);
  });

  it('decides between local and API-held secrets from KMS_MASTER_KEY', () => {
    expect(usesBrokeredSecrets({})).toBe(true);
    expect(usesBrokeredSecrets({ KMS_MASTER_KEY: ' ' })).toBe(true);
    expect(usesBrokeredSecrets({ KMS_MASTER_KEY: 'base64:x' })).toBe(false);
  });

  it('prefers the in-cluster API URL and needs both a URL and a credential', () => {
    expect(
      credentialApiBaseUrl({
        MERGECREW_INTERNAL_API_URL: 'http://api:4000/',
        API_BASE_URL: 'https://x',
      }),
    ).toBe('http://api:4000');
    expect(credentialApiBaseUrl({ API_BASE_URL: 'https://x' })).toBe('https://x');
    expect(credentialApiBaseUrl({})).toBeNull();
    expect(stepCredentialClientFor('s', undefined, { API_BASE_URL: 'https://x' })).toBeUndefined();
    expect(stepCredentialClientFor('s', 'mcs1.a.b', {})).toBeUndefined();
    expect(stepCredentialClientFor('s', 'mcs1.a.b', { API_BASE_URL: 'https://x' })).toBeDefined();
  });
});
