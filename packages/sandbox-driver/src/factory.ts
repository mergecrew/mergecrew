import type { SandboxDriver, SandboxLogger } from './types.js';
import { ProcessDriver } from './process-driver.js';
import { DockerDriver } from './docker-driver.js';
import { K8sDriver } from './k8s-driver.js';
import { buildK8sApiClient } from './k8s-api-client.js';
import { FargateDriver } from './fargate-driver.js';
import { buildFargateApiClient } from './fargate-api-client.js';
import type { SandboxLimits } from './sandbox-limits.js';

export type SandboxMode = 'process' | 'docker' | 'kubernetes' | 'fargate';

export interface SandboxFactoryOpts {
  /**
   * Value of process.env.RUNNER_SANDBOX. Defaults to `docker`. `process`
   * must be asked for explicitly and is for local development only: it
   * runs build steps inside the supervisor itself.
   */
  mode?: string;
  /** Default image for the docker driver. From RUNNER_DEFAULT_IMAGE. */
  defaultImage?: string;
  /** OCI runtime for the docker driver. From RUNNER_OCI_RUNTIME. */
  ociRuntime?: string;
  /** Docker CLI binary; supports `podman` for rootless setups. From RUNNER_DOCKER_BIN. */
  dockerBin?: string;
  /**
   * Docker driver: egress through the runner egress proxy. From
   * `sandboxEgressFromEnv` (RUNNER_SANDBOX_NETWORK, RUNNER_EGRESS_PROXY_*).
   */
  egressProxy?: { network: string; proxyUrl: string; secret: string };
  /** Deprecated: network used when an egress allowlist is set. From RUNNER_EGRESS_NETWORK. */
  egressNetwork?: string;
  /** Deprecated: `--dns` with `egressNetwork`. From RUNNER_DNS_RESOLVER. */
  dnsResolver?: string;
  /** Docker driver: operator resource ceilings (RUNNER_SANDBOX_MAX_*). */
  limits?: SandboxLimits;
  /** Docker driver: allowed image registry prefixes (RUNNER_SANDBOX_IMAGE_REGISTRIES); null = any. */
  allowedImagePrefixes?: string[] | null;
  /** Docker driver: sandbox container lifetime (RUNNER_SANDBOX_MAX_LIFETIME). */
  maxLifetimeMs?: number;
  /** Docker driver: disk guards (RUNNER_SANDBOX_MAX_DISK, RUNNER_WORK_MIN_FREE_DISK). */
  disk?: { minFreeBytes?: number; maxWorkspaceBytes?: number };
  /** Kubernetes namespace where the K8sDriver creates Jobs. From RUNNER_K8S_NAMESPACE. */
  k8sNamespace?: string;
  /** 'default' (kubeconfig) or 'in-cluster'. From RUNNER_K8S_AUTH. */
  k8sAuth?: 'default' | 'in-cluster';
  /** Image used by the K8sDriver when no per-project image is set. From RUNNER_K8S_DEFAULT_IMAGE. */
  k8sDefaultImage?: string;
  /** AWS region for the FargateDriver. From RUNNER_FARGATE_REGION. */
  fargateRegion?: string;
  /** Fargate cluster name/ARN. From RUNNER_FARGATE_CLUSTER. */
  fargateCluster?: string;
  /** Task definition family or ARN. From RUNNER_FARGATE_TASK_DEFINITION. */
  fargateTaskDefinition?: string;
  /** Comma-separated subnet IDs. From RUNNER_FARGATE_SUBNETS. */
  fargateSubnets?: string;
  /** Comma-separated security group IDs. From RUNNER_FARGATE_SG. */
  fargateSecurityGroups?: string;
  /** Default image for Fargate sandboxes. From RUNNER_FARGATE_DEFAULT_IMAGE. */
  fargateDefaultImage?: string;
  logger?: SandboxLogger;
}

/** The sandbox mode used when RUNNER_SANDBOX is unset or empty. */
export const DEFAULT_SANDBOX_MODE: SandboxMode = 'docker';

/**
 * Normalise a RUNNER_SANDBOX value: trimmed, lower-cased, `k8s` folded
 * into `kubernetes`, and unset / empty mapped to the default (`docker`).
 * Unknown values are returned as-is so the factory can reject them.
 */
export function resolveSandboxMode(mode: string | undefined): string {
  const raw = (mode ?? '').trim().toLowerCase();
  if (raw === '') return DEFAULT_SANDBOX_MODE;
  if (raw === 'k8s') return 'kubernetes';
  return raw;
}

/**
 * Sandbox modes the factory recognises but refuses for now. Their
 * sandboxes don't receive the repository checkout: the agent's file
 * tools edit the runner's own copy of the repo, which a Kubernetes Job
 * or an ECS task never sees. The drivers and their wiring below stay
 * for that fix.
 */
export const UNSUPPORTED_SANDBOX_MODES: readonly string[] = ['kubernetes', 'fargate'];

/**
 * The startup error for a RUNNER_SANDBOX value in
 * UNSUPPORTED_SANDBOX_MODES, or null for any other value.
 */
export function unsupportedSandboxModeError(mode: string | undefined): string | null {
  const raw = resolveSandboxMode(mode);
  if (!UNSUPPORTED_SANDBOX_MODES.includes(raw)) return null;
  return (
    `RUNNER_SANDBOX=${raw} is not supported yet: the sandbox doesn't receive the repository checkout. ` +
    'Use docker (unset RUNNER_SANDBOX).'
  );
}

/**
 * Resolve the configured sandbox driver. Defaults to `docker`. Unknown
 * modes throw so a typo doesn't silently fall back to another driver,
 * and so do the modes that aren't supported yet.
 */
export async function buildSandboxDriverAsync(opts: SandboxFactoryOpts = {}): Promise<SandboxDriver> {
  const unsupported = unsupportedSandboxModeError(opts.mode);
  if (unsupported) throw new Error(unsupported);
  const raw = resolveSandboxMode(opts.mode);
  if (raw === 'kubernetes') {
    if (!opts.k8sNamespace) {
      throw new Error('RUNNER_K8S_NAMESPACE is required when RUNNER_SANDBOX=kubernetes');
    }
    const api = await buildK8sApiClient({ kubeConfigLoader: opts.k8sAuth ?? 'default' });
    opts.logger?.info(
      { event: 'runner.sandbox_mode', mode: 'kubernetes' },
      `sandbox driver: kubernetes (ns=${opts.k8sNamespace})`,
    );
    return new K8sDriver({
      api,
      namespace: opts.k8sNamespace,
      defaultImage: opts.k8sDefaultImage ?? opts.defaultImage,
      logger: opts.logger,
    });
  }
  if (raw === 'fargate') {
    if (!opts.fargateRegion || !opts.fargateCluster || !opts.fargateTaskDefinition || !opts.fargateSubnets) {
      throw new Error(
        'RUNNER_FARGATE_REGION, RUNNER_FARGATE_CLUSTER, RUNNER_FARGATE_TASK_DEFINITION and RUNNER_FARGATE_SUBNETS are required when RUNNER_SANDBOX=fargate',
      );
    }
    const api = await buildFargateApiClient({ region: opts.fargateRegion });
    opts.logger?.info(
      { event: 'runner.sandbox_mode', mode: 'fargate' },
      `sandbox driver: fargate (cluster=${opts.fargateCluster})`,
    );
    return new FargateDriver({
      api,
      cluster: opts.fargateCluster,
      taskDefinition: opts.fargateTaskDefinition,
      subnets: splitCsv(opts.fargateSubnets),
      securityGroups: splitCsv(opts.fargateSecurityGroups ?? ''),
      defaultImage: opts.fargateDefaultImage ?? opts.defaultImage,
      logger: opts.logger,
    });
  }
  return buildSandboxDriver(opts);
}

function splitCsv(v: string): string[] {
  return v.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export function buildSandboxDriver(opts: SandboxFactoryOpts = {}): SandboxDriver {
  const unsupported = unsupportedSandboxModeError(opts.mode);
  if (unsupported) throw new Error(unsupported);
  const raw = resolveSandboxMode(opts.mode);
  if (raw === 'kubernetes') {
    throw new Error(
      'RUNNER_SANDBOX=kubernetes requires buildSandboxDriverAsync() (loads @kubernetes/client-node lazily).',
    );
  }
  if (raw === 'fargate') {
    throw new Error(
      'RUNNER_SANDBOX=fargate requires buildSandboxDriverAsync() (loads @aws-sdk/client-ecs lazily).',
    );
  }
  switch (raw) {
    case 'process':
      if (opts.logger) {
        // Multi-line banner is intentional — this is a security-relevant
        // posture choice the operator should not miss in a busy log
        // stream. Suppressing it requires explicitly switching modes.
        opts.logger.warn(
          { event: 'runner.sandbox_mode', mode: 'process' },
          [
            '',
            '┌───────────────────────────────────────────────────────────────────┐',
            '│  UNSANDBOXED RUNNER MODE (process driver): LOCAL DEVELOPMENT ONLY │',
            '│                                                                   │',
            '│  Build steps run inside the supervisor itself: no filesystem,     │',
            '│  network, process or resource isolation. Never use it for         │',
            '│  repositories or tasks you do not fully trust.                    │',
            '│                                                                   │',
            '│  Unset RUNNER_SANDBOX (default: docker) for per-run containers.   │',
            '│  Production refuses this mode; see                                │',
            '│    docs/self-hosting.md                 │',
            '└───────────────────────────────────────────────────────────────────┘',
            '',
          ].join('\n'),
        );
      }
      return new ProcessDriver({ logger: opts.logger });
    case 'docker':
      opts.logger?.info(
        { event: 'runner.sandbox_mode', mode: 'docker' },
        'sandbox driver: docker (per-run container isolation enabled)',
      );
      return new DockerDriver({
        defaultImage: opts.defaultImage,
        ociRuntime: opts.ociRuntime,
        dockerBin: opts.dockerBin,
        egressProxy: opts.egressProxy,
        egressNetwork: opts.egressNetwork,
        dnsResolver: opts.dnsResolver,
        limits: opts.limits,
        allowedImagePrefixes: opts.allowedImagePrefixes,
        maxLifetimeMs: opts.maxLifetimeMs,
        disk: opts.disk,
        logger: opts.logger,
      });
    default:
      throw new Error(
        `RUNNER_SANDBOX value not recognized: "${raw}". Expected one of: process, docker, kubernetes, fargate.`,
      );
  }
}
