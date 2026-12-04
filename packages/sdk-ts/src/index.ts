import createClient, { type Client, type ClientOptions } from 'openapi-fetch';
import type { paths } from './generated.js';

export type { paths } from './generated.js';
export type MergecrewClient = Client<paths>;
export { verifyWebhook, WebhookVerificationError } from './webhook.js';
export type { VerifyWebhookOptions } from './webhook.js';

export interface MergecrewOptions {
  /** Bearer token. Either a `mc_live_…` API key (#138) or a user JWT. */
  apiKey: string;
  /** Your Mergecrew API URL, e.g. `https://mergecrew.example.com` or `http://localhost:4000` in local dev. */
  baseUrl: string;
  /** Optional overrides forwarded to openapi-fetch (custom fetch, headers, etc). */
  clientOptions?: Omit<ClientOptions, 'baseUrl' | 'headers'>;
}

/**
 * Construct a typed Mergecrew API client. Every path/method from the
 * committed OpenAPI snapshot (`docs/openapi.json`) is reachable via
 * `client.GET('/v1/orgs/{slug}/runs', { params: { path: { slug } } })`
 * with end-to-end types.
 *
 * @example
 *   const mc = createMergecrew({
 *     apiKey: process.env.MERGECREW_KEY!,
 *     baseUrl: 'https://mergecrew.example.com',
 *   });
 *   const { data, error } = await mc.GET('/v1/orgs/{slug}/projects', {
 *     params: { path: { slug: 'demo' } },
 *   });
 */
export function createMergecrew(options: MergecrewOptions): MergecrewClient {
  if (!options.baseUrl) throw new Error('baseUrl is required: your Mergecrew API URL');
  return createClient<paths>({
    baseUrl: options.baseUrl,
    headers: {
      authorization: `Bearer ${options.apiKey}`,
    },
    ...(options.clientOptions ?? {}),
  });
}
