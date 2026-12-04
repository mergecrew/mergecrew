/**
 * The one local model the quickstart paths use (#891): the compose
 * `with-ollama` pull, `pnpm bootstrap`, the README and the provider probe.
 * It has to be tool-capable (the planner, coder and reviewer bind tools),
 * which the catalog grants every `qwen3*` model. `scripts/bootstrap.ts`
 * and `docker-compose.full.yml` can't import this, so
 * packages/llm/test/ollama-defaults.test.ts checks they name the same
 * model.
 */
export const DEFAULT_OLLAMA_MODEL = 'qwen3:4b';

/**
 * A profile's `preferenceOrder` as the router reads it:
 * `"<providerId>/<modelId>"` strings. Older bootstrap scripts wrote
 * `{ providerId, modelId }` objects, which the router can't resolve; those
 * are converted. Anything else is dropped.
 */
export function normalizePreferenceOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      if (entry.includes('/')) out.push(entry);
    } else if (entry && typeof entry === 'object') {
      const { providerId, modelId } = entry as { providerId?: unknown; modelId?: unknown };
      if (typeof providerId === 'string' && providerId && typeof modelId === 'string' && modelId) {
        out.push(`${providerId}/${modelId}`);
      }
    }
  }
  return out;
}
