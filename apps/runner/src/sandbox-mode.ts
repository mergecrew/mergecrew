/**
 * Sandbox mode guard.
 *
 * `RUNNER_SANDBOX=process` runs build and test commands inside the
 * supervisor's own process tree, with no filesystem, network or
 * resource isolation. It exists for local development. A production
 * runner (`NODE_ENV=production`) refuses to start with it unless the
 * operator sets the explicit opt-in below, which is named so it stands
 * out in any `.env` review.
 *
 * `kubernetes` and `fargate` are refused in every environment until
 * their sandboxes get the repository checkout (see
 * UNSUPPORTED_SANDBOX_MODES in @mergecrew/sandbox-driver).
 *
 * The default mode (RUNNER_SANDBOX unset) is `docker`.
 */
import { resolveSandboxMode, unsupportedSandboxModeError } from '@mergecrew/sandbox-driver';

export const UNSANDBOXED_OPT_IN_ENV = 'MERGECREW_UNSAFE_ALLOW_UNSANDBOXED_RUNNER';

/** Returns an error message when the sandbox mode is not allowed in this environment, else null. */
export function sandboxModeError(env: NodeJS.ProcessEnv): string | null {
  const unsupported = unsupportedSandboxModeError(env.RUNNER_SANDBOX);
  if (unsupported) return unsupported;
  const mode = resolveSandboxMode(env.RUNNER_SANDBOX);
  if (mode !== 'process') return null;
  if ((env.NODE_ENV ?? '').trim() !== 'production') return null;
  if ((env[UNSANDBOXED_OPT_IN_ENV] ?? '').trim() === '1') return null;
  return (
    'RUNNER_SANDBOX=process runs build steps inside the runner itself and is for local development only; ' +
    'it is refused when NODE_ENV=production. Unset RUNNER_SANDBOX (the default is docker). ' +
    `To run unsandboxed anyway, set ${UNSANDBOXED_OPT_IN_ENV}=1.`
  );
}

/** True when the runner runs unsandboxed in production through the explicit opt-in. */
export function unsandboxedProductionOptIn(env: NodeJS.ProcessEnv): boolean {
  return (
    resolveSandboxMode(env.RUNNER_SANDBOX) === 'process' &&
    (env.NODE_ENV ?? '').trim() === 'production' &&
    (env[UNSANDBOXED_OPT_IN_ENV] ?? '').trim() === '1'
  );
}
