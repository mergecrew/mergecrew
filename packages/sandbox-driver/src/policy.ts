/**
 * The pure policy surface of the sandbox driver: shared settings, image
 * reference rules and the bind-mount root check. No I/O and no
 * third-party imports, so a service that only enforces the policy (the
 * Docker API policy proxy) can load it without the drivers.
 *
 * Import as `@mergecrew/sandbox-driver/policy`.
 */
export {
  SANDBOX_SETTINGS_DEFAULTS,
  parseDurationMs,
  parseMemoryMb,
  sandboxCacheRootFromEnv,
  sandboxCpuMemoryFromEnv,
  sandboxDefaultImageFromEnv,
  sandboxImagePrefixesFromEnv,
  sandboxMaxPidsFromEnv,
  sandboxNetworksFromEnv,
} from './sandbox-settings.js';
export {
  imageAllowed,
  imageRepository,
  parseImagePrefixes,
  qualifyImageRef,
} from './sandbox-limits.js';
export { SANDBOX_NAME_PATTERN, isInsideRoot, isValidImageRef } from './run-args-policy.js';
export { SANDBOX_UID, SANDBOX_GID } from './docker-driver-constants.js';
