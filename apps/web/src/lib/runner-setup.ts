/**
 * Bring-your-own runner setup copy shared by the setup wizard's runner
 * step and the runner profile page. Free of React and the `@/` alias so
 * it's unit-tested.
 */

/** The self-hosted runner guide (Compose, systemd, troubleshooting). */
export const RUNNER_AGENT_DOC_URL =
  'https://github.com/mergecrew/mergecrew/blob/main/docs/03-infrastructure/34-runner-agent.md';

/** Published for linux/amd64 and linux/arm64. */
export const RUNNER_AGENT_IMAGE = 'ghcr.io/mergecrew/runner-agent:latest';

/**
 * The `docker run` command to start a self-hosted runner, with the token
 * left as a placeholder: the real one is shown once, on Agent tokens.
 */
export function runnerAgentCommand(opts: {
  apiUrl: string;
  orgSlug: string;
  name?: string;
}): string {
  return [
    'docker run -d --restart unless-stopped \\',
    '  --name mergecrew-runner \\',
    '  -v /var/run/docker.sock:/var/run/docker.sock \\',
    `  ${RUNNER_AGENT_IMAGE} \\`,
    `    --token mca_${opts.orgSlug}_<token-from-agent-tokens> \\`,
    `    --api-url ${opts.apiUrl} \\`,
    `    --name ${opts.name ?? 'my-runner'}`,
  ].join('\n');
}

export type RunnerStepState =
  /** No usable runner: the org has to connect its own (or pick the built-in one). */
  | 'connect'
  /** Self-hosted profile chosen; waiting for a runner to check in. */
  | 'waiting'
  /** Some other reason; show it and link to the runner page. */
  | 'other';

/** Which guidance the wizard's runner step shows for a readiness blocker code. */
export function runnerStepState(blockerCode: string | null | undefined): RunnerStepState {
  switch (blockerCode) {
    case 'runner_profile_missing':
    case 'runner_not_trusted':
    case undefined:
    case null:
      return 'connect';
    case 'runner_not_checked_in':
      return 'waiting';
    default:
      return 'other';
  }
}
