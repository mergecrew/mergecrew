import type { ModelCapability } from '@mergecrew/domain';
import { normalizePreferenceOrder } from './ollama-defaults.js';
import type { LlmProfile } from './types.js';

/** Name of the profile Mergecrew creates when an org adds its first provider. */
export const DEFAULT_PROFILE_NAME = 'default';

export interface LlmProfileRowLike {
  id: string;
  name: string;
  createdAt: Date;
  preferenceOrder: unknown;
  capabilityRouting: unknown;
}

function oldestFirst<T extends Pick<LlmProfileRowLike, 'id' | 'createdAt'>>(a: T, b: T): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
}

/**
 * The org's default LLM profile, the one runs and nightly evals use:
 *   1. the profile the org points at (`organizations.default_llm_profile_id`),
 *   2. else the profile named `default` (created with the org's first
 *      provider),
 *   3. else the oldest profile.
 * Deterministic for the same rows, whatever order they were read in.
 * Undefined when the org has no profiles.
 */
export function selectDefaultProfile<
  T extends Pick<LlmProfileRowLike, 'id' | 'name' | 'createdAt'>,
>(profiles: readonly T[], defaultProfileId?: string | null): T | undefined {
  if (defaultProfileId) {
    const pinned = profiles.find((p) => p.id === defaultProfileId);
    if (pinned) return pinned;
  }
  const sorted = [...profiles].sort(oldestFirst);
  return sorted.find((p) => p.name === DEFAULT_PROFILE_NAME) ?? sorted[0];
}

/** A stored `llm_profiles` row as the router reads it. */
export function llmProfileFromRow(row: LlmProfileRowLike): LlmProfile {
  return {
    id: row.id,
    name: row.name,
    // Rows written by older bootstrap scripts hold { providerId, modelId }
    // objects; the router only reads "<providerId>/<modelId>" strings.
    preferenceOrder: normalizePreferenceOrder(row.preferenceOrder),
    capabilityRouting: (row.capabilityRouting ?? {}) as Record<string, ModelCapability>,
  };
}
