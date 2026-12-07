/**
 * The outbound secret scanner lives in @mergecrew/domain, so services
 * that don't load the skills (the orchestrator posting issue comments)
 * use the same guard. Re-exported here for the skills and their callers.
 */
export {
  OutboundSecretError,
  __clearRegisteredSecretsForTests,
  assertNoSecrets,
  assertNoSecretsInValue,
  knownSecretValues,
  redactSecrets,
  redactSecretsInValue,
  registerKnownSecret,
  scanText,
  scanValue,
  type ScanOpts,
  type SecretFinding,
} from '@mergecrew/domain';
