/**
 * Runner image variant guard.
 *
 * `infra/docker/Dockerfile.runner` has a `runtime-slim` target that
 * leaves out the build toolchain (python3, make, gcc, ...) the full
 * image ships. That is only safe when build/test steps run in separate
 * sandbox containers (RUNNER_SANDBOX=docker / kubernetes / fargate).
 * With the process driver they would run inside the runner container
 * itself and fail deep into a run with "command not found", so the
 * runner refuses to start instead.
 *
 * The slim image sets MERGECREW_RUNNER_IMAGE_VARIANT=slim.
 */

export const IMAGE_VARIANT_ENV = 'MERGECREW_RUNNER_IMAGE_VARIANT';

/** Returns an error message when the image variant can't run the selected sandbox mode, else null. */
export function imageVariantError(env: NodeJS.ProcessEnv): string | null {
  const variant = (env[IMAGE_VARIANT_ENV] ?? '').trim().toLowerCase();
  if (variant !== 'slim') return null;
  const mode = (env.RUNNER_SANDBOX ?? '').trim().toLowerCase() || 'process';
  if (mode !== 'process') return null;
  return (
    `This is the slim runner image (${IMAGE_VARIANT_ENV}=slim), which has no build toolchain, ` +
    `but RUNNER_SANDBOX=${env.RUNNER_SANDBOX?.trim() ? mode : 'process (default)'} runs builds inside the runner container. ` +
    'Set RUNNER_SANDBOX=docker (or kubernetes / fargate), or use the full runner image ' +
    '(default Dockerfile.runner target; unset RUNNER_IMAGE_VARIANT with docker-compose.prod.yml).'
  );
}
