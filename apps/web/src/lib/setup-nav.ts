/**
 * Links into the org setup wizard. Kept free of React and the `@/` alias
 * so it's unit-tested.
 */

/** localStorage key for "the setup card was dismissed" — per org (#879). */
export function setupCardDismissKey(orgSlug: string): string {
  return `mergecrew:org-setup-card-dismissed:${orgSlug}`;
}

/** The wizard, opened on one step (`?step=`), e.g. to change a finished one. */
export function wizardStepHref(orgSlug: string, stepKey: string): string {
  return `/orgs/${orgSlug}/onboarding?step=${encodeURIComponent(stepKey)}`;
}

export type WizardRowState = 'complete' | 'active' | 'upcoming' | 'locked';

/**
 * Each wizard row's state from the API's step statuses (#879): finished
 * rows stay finished wherever they are, the open row is the one asked
 * for (`?step=`) or else the first pending one, and a project step waits
 * ("locked") only while there's no project yet.
 */
export function wizardRowStates(
  steps: Array<{ key: string; status: 'complete' | 'pending' }>,
  opts: { requestedStep?: string | null; hasProject: boolean },
): WizardRowState[] {
  const projectSteps = new Set(['connected_repo', 'deploy_target', 'promotion_strategy']);
  const requested = steps.findIndex((s) => s.key === opts.requestedStep);
  // A finished step can be reopened to change it, except creating the
  // first project (that would create another one); a project step needs
  // the project to exist.
  const reopenable = (i: number) =>
    i >= 0 &&
    !(projectSteps.has(steps[i]!.key) && !opts.hasProject) &&
    (steps[i]!.status === 'pending' || steps[i]!.key !== 'first_project');
  const open = reopenable(requested) ? requested : steps.findIndex((s) => s.status === 'pending');
  return steps.map((s, i) => {
    if (i === open) return 'active';
    if (s.status === 'complete') return 'complete';
    if (projectSteps.has(s.key) && !opts.hasProject) return 'locked';
    return 'upcoming';
  });
}

/** Steps a finished row can be reopened for (see `wizardRowStates`). */
export function canReopenStep(stepKey: string): boolean {
  return stepKey !== 'first_project';
}
