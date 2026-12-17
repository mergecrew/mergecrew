/**
 * Bring-your-own runner setup copy shared by the setup wizard's runner
 * step and the runner profile page. Free of React and the `@/` alias so
 * it's unit-tested.
 */

/** The self-hosted runner guide (Compose, systemd, troubleshooting). */
export const RUNNER_AGENT_DOC_URL =
  'https://github.com/mergecrew/mergecrew/blob/main/docs/runners.md#bring-your-own-runner';

/** Published for linux/amd64 and linux/arm64. */
export const RUNNER_AGENT_IMAGE = 'ghcr.io/mergecrew/runner-agent:latest';

/**
 * Host directory for the runner's per-run checkouts. The sandbox
 * containers are created by the host's Docker daemon, which mounts this
 * path from the host, so the runner container mounts it at the same
 * path. The image's `node` user (uid 1000) must own it.
 */
export const RUNNER_AGENT_WORKSPACE = '/var/lib/mergecrew-runner';
const RUNNER_AGENT_UID = 1000;

/**
 * The commands to start a self-hosted runner on a Linux host: create the
 * workspace directory once, then `docker run`. `--group-add` gives the
 * image's non-root user the group of the host's Docker socket. Without
 * `token`, the token is a placeholder: the real one is shown once, on
 * Agent tokens.
 */
export function runnerAgentCommand(opts: {
  apiUrl: string;
  orgSlug: string;
  name?: string;
  token?: string;
}): string {
  const token = opts.token ?? `mca_${opts.orgSlug}_<token-from-agent-tokens>`;
  return [
    `sudo install -d -o ${RUNNER_AGENT_UID} -g ${RUNNER_AGENT_UID} ${RUNNER_AGENT_WORKSPACE}`,
    'docker run -d --restart unless-stopped \\',
    '  --name mergecrew-runner \\',
    '  --group-add "$(stat -c %g /var/run/docker.sock)" \\',
    '  -v /var/run/docker.sock:/var/run/docker.sock \\',
    `  -v ${RUNNER_AGENT_WORKSPACE}:${RUNNER_AGENT_WORKSPACE} \\`,
    `  ${RUNNER_AGENT_IMAGE} \\`,
    `    --token ${token} \\`,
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
    case 'runner_offline':
      return 'waiting';
    default:
      return 'other';
  }
}
