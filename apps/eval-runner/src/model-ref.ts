import type { ProviderConfig } from '@mergecrew/llm';

/**
 * A profile ref is `<providerId>/<modelId>` (what the provider-created
 * profile stores) or `<providerKind>/<modelId>` (what the profile editor
 * offers); resolve it the way the run-time router does.
 */
export function resolveEvalModel(
  configs: ProviderConfig[],
  ref: string,
): { provider: ProviderConfig; modelId: string } | null {
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return null;
  const head = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  const provider =
    configs.find((c) => c.id === head) ??
    configs.find((c) => c.kind === head && c.models.includes(modelId)) ??
    configs.find((c) => c.kind === head);
  return provider ? { provider, modelId } : null;
}
