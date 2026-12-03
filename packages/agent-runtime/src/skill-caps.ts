/**
 * Per-step use caps for client-executed skills, from the lifecycle
 * binding `{ name: 'web.fetch_url', config: { maxUses: 12 } }`. The loop
 * refuses a call once the skill has run `maxUses` times in the step and
 * tells the model to carry on with what it has. (`web.search` is an
 * Anthropic server tool and passes its own `max_uses`; it isn't counted
 * here.)
 */

type SkillBinding = string | { name: string; config?: Record<string, unknown> };

/** Upper bound for any configured cap. */
export const MAX_SKILL_USES_PER_STEP = 50;

export function skillUseCaps(skills: readonly SkillBinding[]): Map<string, number> {
  const caps = new Map<string, number>();
  for (const s of skills) {
    if (typeof s === 'string' || s.name === 'web.search') continue;
    const raw = s.config?.maxUses;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
      caps.set(s.name, Math.min(raw, MAX_SKILL_USES_PER_STEP));
    }
  }
  return caps;
}

/**
 * `web.fetch_url` for read-only kinds (a source-checking reviewer): only
 * as an explicit, capped opt-in. Bound without `config.maxUses` it stays
 * hidden, like every other `write_external` skill.
 */
export const READ_ONLY_CAPPED_FETCH_SKILL = 'web.fetch_url';
