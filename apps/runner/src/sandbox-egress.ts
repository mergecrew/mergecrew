/**
 * What a step's sandbox may reach (docs/runners.md#network-egress):
 *
 *   - `runner.egress.allow` from mergecrew.yaml, as before;
 *   - plus, unless `runner.egress.registries: false`, the package
 *     registries for the stack detected in the checkout, so installs and
 *     tests work with no project setup.
 *
 * The docker driver enforces both through the egress proxy when the
 * runner has one, and otherwise keeps the sandbox on `--network none`.
 * Drivers that filter at the network level (k8s, Fargate) only see
 * `allow`, so the registry defaults never widen their policy.
 */
import type { RunnerEgressConfig } from '@mergecrew/domain';
import { detectStack, stackRegistryHosts, type ProjectStack } from '@mergecrew/skills';

export interface SandboxEgressRequest {
  /** `runner.egress.allow`; null when the project has no egress block. */
  allow: string[] | null;
  /** Registry hosts for the detected stack; empty when opted out. */
  defaultHosts: string[];
}

/**
 * `registries` is optional in the schema (and absent from lifecycles
 * saved before it existed): only an explicit `false` opts out.
 */
export function registriesEnabled(egress: Partial<RunnerEgressConfig> | undefined | null): boolean {
  return egress?.registries !== false;
}

export async function sandboxEgressRequest(
  egress: Partial<RunnerEgressConfig> | undefined | null,
  workspacePath: string,
  detect: (
    workspacePath: string,
  ) => Promise<Pick<ProjectStack, 'language' | 'packageManager'>> = detectStack,
): Promise<SandboxEgressRequest> {
  const allow = egress?.allow ?? null;
  if (!registriesEnabled(egress)) return { allow, defaultHosts: [] };
  const stack = await detect(workspacePath).catch(() => null);
  return { allow, defaultHosts: stackRegistryHosts(stack) };
}
