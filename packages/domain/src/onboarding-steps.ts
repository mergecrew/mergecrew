/**
 * The org setup wizard's steps, in order. The API evaluates them
 * (`GET /v1/orgs/:slug/onboarding`) and the web lists them before an org
 * exists, so the count and the labels come from one place (#875).
 */
export const ONBOARDING_STEPS = [
  { key: 'llm_provider', label: 'Add an LLM provider' },
  { key: 'runner_profile', label: 'Connect a runner' },
  { key: 'first_project', label: 'Create your first project' },
  { key: 'connected_repo', label: 'Connect a repo' },
  { key: 'deploy_target', label: 'Add a dev deploy target' },
  { key: 'promotion_strategy', label: 'Set the prod promotion strategy' },
] as const;

export type OnboardingStepKey = (typeof ONBOARDING_STEPS)[number]['key'];

export function onboardingStepLabel(key: OnboardingStepKey): string {
  return ONBOARDING_STEPS.find((s) => s.key === key)!.label;
}
