import type { CustomSkillDef } from '@mergecrew/domain';
import type { AnySkill } from './types.js';
import { readBodyLimited } from '@mergecrew/net';
import { skillFetch } from './egress-policy.js';

/**
 * Build a runnable skill from a `CustomSkillDef` declared in `mergecrew.yaml`.
 *
 * Custom skills are HTTP-based: the agent calls them by name, the runner POSTs
 * the input JSON to the configured `endpoint`, and the response body becomes
 * the skill output. This is the seam users extend to integrate their own
 * tools without forking the runner.
 *
 * Skills without an `endpoint` are inert; calling them throws so the failure
 * is loud rather than silently no-op.
 *
 * `authRef` (a secret name to authenticate with) parses but isn't sent
 * yet, so a skill that sets it throws instead of calling its endpoint
 * without the credentials it expects. Lifecycle validation warns about it
 * (`customSkillWarnings` in @mergecrew/domain).
 */
export function buildHttpSkill(name: string, def: CustomSkillDef): AnySkill {
  return {
    name,
    description: def.description,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    sideEffectClass: def.sideEffectClass,
    capabilities: ['net.outbound'],
    timeoutMs: 30_000,
    async execute(input: unknown, ctx) {
      if (!def.endpoint) {
        throw new Error(
          `custom skill "${name}" has no endpoint configured in mergecrew.yaml`,
        );
      }
      if (def.authRef) {
        throw new Error(
          `custom skill "${name}" was not called: auth for custom skills isn't supported yet, and it sets authRef. Remove authRef from mergecrew.yaml to call it without credentials`,
        );
      }
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-mergecrew-org-id': ctx.organizationId,
        'x-mergecrew-project-id': ctx.projectId,
      };
      if (ctx.runId) headers['x-mergecrew-run-id'] = ctx.runId;

      // Allowlist + private/metadata address checks on every hop, socket
      // pinned to the vetted address (see egress-policy.ts).
      const r = await skillFetch(
        def.endpoint,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ input }),
          signal: ctx.abortSignal,
        },
        ctx,
        name,
        { timeoutMs: 30_000 },
      );
      const { buffer, truncated } = await readBodyLimited(r, 2_000_000);
      if (!r.ok) {
        throw new Error(`custom skill "${name}" returned HTTP ${r.status}`);
      }
      if (truncated) {
        throw new Error(`custom skill "${name}" response exceeded 2 MB`);
      }
      let output: unknown;
      try {
        output = JSON.parse(buffer.toString('utf8'));
      } catch {
        output = {};
      }
      return { output, brief: `${name} (HTTP ${r.status})` };
    },
  };
}
