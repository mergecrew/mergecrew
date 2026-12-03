/**
 * `SkillExecutor.execute` returns `{ output, brief }`, and the agent loop
 * records that whole result as the tool call's output. Readers that want
 * the skill's own output (the commit's `branch`, a build's `exitCode`)
 * unwrap it here. Error results (`{ error }`) pass through unchanged.
 */
export function skillOutput<T>(recorded: unknown): T | null {
  if (recorded && typeof recorded === 'object' && 'output' in recorded) {
    return ((recorded as { output?: unknown }).output ?? null) as T | null;
  }
  return (recorded ?? null) as T | null;
}
