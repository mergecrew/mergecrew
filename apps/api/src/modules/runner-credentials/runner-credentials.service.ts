import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { getGitHubAppCredentials } from '@mergecrew/adapters-vcs';
import {
  STEP_CREDENTIAL_PREFIX,
  stepCredentialKey,
  verifyStepCredential,
  type StepCredentialClaims,
} from '@mergecrew/db';
import { PrismaService } from '../../common/prisma.service.js';
import { CryptoService } from '../../common/crypto.service.js';
import { LoggerService } from '../../common/logger.service.js';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { githubActionsProviderForOrg } from '../../common/github-actions-provider.js';

/** Project secrets a runner step may receive (the tracker and error-tracker tokens). */
export const RUNNER_PROJECT_SECRET_NAMES = ['TRACKER_TOKEN', 'ERROR_TRACKER_TOKEN'] as const;

/**
 * Installation-token permissions a step may ask for: what the runner's
 * GitHub calls use (clone, push, pull requests, issues, checks). No
 * `actions`, no `workflows`, no administration.
 */
export const RUNNER_TOKEN_PERMISSIONS = new Set([
  'contents',
  'pull_requests',
  'issues',
  'metadata',
  'checks',
  'statuses',
]);

/**
 * Read-only permissions a step may add when its project's dev deploy
 * target is a GitHub Actions workflow on the connected repository: to
 * follow the deploy run and read the environment URL its job reports.
 * Starting a workflow (Actions write) stays with the API, see
 * `RunnerCredentialsService.deployDispatch`.
 */
export const RUNNER_DEPLOY_READ_PERMISSIONS = new Set(['actions', 'deployments']);

/** Step statuses for which credentials are still handed out. */
const ACTIVE_STEP_STATUSES = new Set(['pending', 'running']);
/** Run statuses after which none of the run's steps gets credentials. */
const FINISHED_RUN_STATUSES = new Set(['done', 'failed', 'cancelled']);

export interface StepSecrets {
  /** Decrypted credential per LLM provider id, for the step's org. */
  llmProviders: Record<string, string>;
  /** Decrypted project secrets by name (subset of RUNNER_PROJECT_SECRET_NAMES). */
  projectSecrets: Record<string, string>;
  /** The org's GitHub Actions runner-profile token, when that profile is in use. */
  githubActionsToken?: string;
}

export interface InstallationTokenInput {
  installationId: string;
  repositoryIds?: number[];
  repositoryNames?: string[];
  permissions?: Record<string, string>;
}

export interface DeployDispatchInput {
  /** A branch of one of the project's changesets with an open pull request. */
  branch: string;
  /** Head commit of `branch` (40 hex), for `${ref.sha}`; empty when unknown. */
  sha?: string;
  correlationId: string;
}

/**
 * Hands a running step exactly the credentials it needs, so the runner
 * process holds no KMS master key and no GitHub App private key. Every
 * call is authenticated by the step credential the orchestrator minted
 * for that step (see @mergecrew/db step-credential) and logged.
 */
@Injectable()
export class RunnerCredentialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly logger: LoggerService,
  ) {}

  /**
   * Verify the bearer credential and that it names this step, issued for
   * the step's current dispatch, while the step is still pending or
   * running and its run hasn't finished. Every call reads the step, so a
   * finished, failed or cancelled step (or run), or a re-dispatch, makes
   * the credential unusable at once.
   */
  async authorize(authHeader: string | undefined, stepId: string): Promise<StepCredentialClaims> {
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : '';
    if (!token.startsWith(STEP_CREDENTIAL_PREFIX))
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    const key = stepCredentialKey();
    if (!key) {
      throw new ServiceUnavailableException({
        code: 'STEP_CREDENTIALS_UNCONFIGURED',
        message: 'MERGECREW_STEP_CREDENTIAL_KEY is not set on the API',
      });
    }
    let claims: StepCredentialClaims;
    try {
      claims = verifyStepCredential(token, key);
    } catch {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    if (claims.stepId !== stepId) throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    const step = await this.prisma.withTenant(claims.organizationId, (tx) =>
      tx.agentStep.findUnique({
        where: { id: stepId },
        select: {
          organizationId: true,
          status: true,
          credentialGeneration: true,
          workflowRun: { select: { dailyRun: { select: { projectId: true, status: true } } } },
        },
      }),
    );
    if (
      !step ||
      step.organizationId !== claims.organizationId ||
      step.workflowRun?.dailyRun?.projectId !== claims.projectId
    ) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    if (step.credentialGeneration !== claims.generation) {
      // Issued for an earlier dispatch of this step.
      throw new UnauthorizedException({ code: 'STEP_CREDENTIAL_SUPERSEDED' });
    }
    if (!ACTIVE_STEP_STATUSES.has(step.status)) {
      throw new ForbiddenException({ code: 'STEP_NOT_ACTIVE', message: `step is ${step.status}` });
    }
    const runStatus = step.workflowRun?.dailyRun?.status;
    if (runStatus && FINISHED_RUN_STATUSES.has(runStatus)) {
      throw new ForbiddenException({ code: 'STEP_NOT_ACTIVE', message: `run is ${runStatus}` });
    }
    return claims;
  }

  async stepSecrets(claims: StepCredentialClaims): Promise<StepSecrets> {
    const { organizationId, projectId, stepId } = claims;
    const [providers, secrets, profile] = await this.prisma.withTenant(
      organizationId,
      async (tx) =>
        [
          await tx.llmProvider.findMany({
            where: { organizationId },
            select: { id: true, credentialCiphertext: true },
          }),
          await tx.projectSecret.findMany({
            where: { projectId, name: { in: [...RUNNER_PROJECT_SECRET_NAMES] } },
            select: { name: true, ciphertext: true },
          }),
          await tx.runnerProfile.findUnique({
            where: { organizationId },
            select: { kind: true, githubTokenCiphertext: true },
          }),
        ] as const,
    );
    const out: StepSecrets = { llmProviders: {}, projectSecrets: {} };
    for (const p of providers) {
      if (p.credentialCiphertext)
        out.llmProviders[p.id] = this.crypto.decrypt(p.credentialCiphertext);
    }
    for (const s of secrets) out.projectSecrets[s.name] = this.crypto.decrypt(s.ciphertext);
    if (profile?.kind === 'github_actions' && profile.githubTokenCiphertext) {
      out.githubActionsToken = this.crypto.decrypt(profile.githubTokenCiphertext);
    }
    this.logger.info('runner step credentials issued', {
      event: 'runner.credentials_issued',
      stepId,
      organizationId,
      projectId,
      llmProviders: Object.keys(out.llmProviders).length,
      projectSecrets: Object.keys(out.projectSecrets),
      githubActionsToken: out.githubActionsToken !== undefined,
    });
    return out;
  }

  /**
   * Mint a GitHub installation token for the step's connected repository
   * only, with an explicit, bounded permission set.
   */
  async installationToken(
    claims: StepCredentialClaims,
    input: InstallationTokenInput,
  ): Promise<{ token: string }> {
    const { organizationId, projectId, stepId } = claims;
    const creds = getGitHubAppCredentials();
    if (!creds) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_APP_UNCONFIGURED',
        message: 'GitHub App is not configured',
      });
    }
    const repo = await this.connectedGitHubRepo(organizationId, projectId);
    if (!repo || repo.installationId !== input.installationId) {
      throw new ForbiddenException({
        code: 'REPO_NOT_CONNECTED',
        message: 'installation is not the project’s connected repository',
      });
    }
    const repoName = repo.repoFullName.split('/')[1]?.toLowerCase();
    const byId =
      input.repositoryIds?.length === 1 &&
      repo.repoId != null &&
      String(input.repositoryIds[0]) === String(repo.repoId);
    const byName =
      input.repositoryNames?.length === 1 && input.repositoryNames[0]!.toLowerCase() === repoName;
    if (!byId && !byName) {
      throw new ForbiddenException({
        code: 'REPO_SCOPE_REQUIRED',
        message: 'the token must be scoped to the project’s connected repository',
      });
    }
    const permissions = input.permissions ?? {};
    const entries = Object.entries(permissions);
    if (entries.length === 0) {
      throw new ForbiddenException({
        code: 'PERMISSIONS_REQUIRED',
        message: 'explicit token permissions are required',
      });
    }
    const wantsDeployRead = entries.some(([name]) => RUNNER_DEPLOY_READ_PERMISSIONS.has(name));
    const deployReadAllowed =
      wantsDeployRead && (await this.actionsDevTarget(organizationId, projectId, repo)) !== null;
    for (const [name, level] of entries) {
      const allowed = RUNNER_TOKEN_PERMISSIONS.has(name)
        ? level === 'read' || level === 'write'
        : RUNNER_DEPLOY_READ_PERMISSIONS.has(name) && deployReadAllowed && level === 'read';
      if (!allowed) {
        throw new ForbiddenException({
          code: 'PERMISSION_NOT_ALLOWED',
          message: `permission not allowed: ${name}`,
        });
      }
    }
    const provider = githubProviderForOrg(this.prisma, organizationId, creds);
    const token = await provider.getInstallationToken(repo.installationId, {
      ...(byId ? { repoId: String(repo.repoId) } : { repoFullName: repo.repoFullName }),
      permissions: permissions as Record<string, 'read' | 'write'>,
    });
    this.logger.info('runner installation token issued', {
      event: 'runner.installation_token_issued',
      stepId,
      organizationId,
      projectId,
      repo: repo.repoFullName,
      permissions,
    });
    return { token };
  }

  /**
   * Start the project's dev deploy workflow for one of its changeset
   * branches. The runner holds no Actions-write token, so it asks the
   * API to dispatch; the API takes everything but the branch, commit and
   * correlation id from the stored dev target, so a step can only start
   * that one workflow, on a branch Mergecrew opened a pull request for.
   */
  async deployDispatch(
    claims: StepCredentialClaims,
    input: DeployDispatchInput,
  ): Promise<{ correlationInputSent: boolean }> {
    const { organizationId, projectId, stepId } = claims;
    const creds = getGitHubAppCredentials();
    if (!creds) {
      throw new ServiceUnavailableException({
        code: 'GITHUB_APP_UNCONFIGURED',
        message: 'GitHub App is not configured',
      });
    }
    const repo = await this.connectedGitHubRepo(organizationId, projectId);
    if (!repo) {
      throw new ForbiddenException({
        code: 'REPO_NOT_CONNECTED',
        message: 'the project has no connected GitHub repository',
      });
    }
    const dt = await this.actionsDevTarget(organizationId, projectId, repo);
    const cfg = (dt?.config ?? {}) as { triggerMode?: string; workflowFilename?: string };
    if (!dt || (cfg.triggerMode ?? 'dispatch') !== 'dispatch') {
      throw new ForbiddenException({
        code: 'DEPLOY_TARGET_NOT_DISPATCHABLE',
        message:
          'the project’s dev deploy target is not a dispatch-mode GitHub Actions workflow on the connected repository',
      });
    }
    const changeset = await this.prisma.withTenant(organizationId, (tx) =>
      tx.changeset.findFirst({
        where: { projectId, branch: input.branch, prNumber: { not: null } },
        select: { id: true },
      }),
    );
    if (!changeset) {
      throw new ForbiddenException({
        code: 'BRANCH_NOT_A_CHANGESET',
        message: 'the branch is not a changeset branch with a pull request in this project',
      });
    }
    const provider = githubActionsProviderForOrg(this.prisma, organizationId, creds);
    const result = await provider.dispatch(
      { id: dt.id, kind: 'dev', adapterId: 'github-actions', config: dt.config },
      { branch: input.branch, sha: input.sha ?? '', correlationId: input.correlationId },
    );
    this.logger.info('runner deploy dispatched', {
      event: 'runner.deploy_dispatched',
      stepId,
      organizationId,
      projectId,
      deployTargetId: dt.id,
      changesetId: changeset.id,
      workflow: cfg.workflowFilename,
      correlationInputSent: result.correlationInputSent,
    });
    return result;
  }

  private async connectedGitHubRepo(organizationId: string, projectId: string) {
    const repo = await this.prisma.withTenant(organizationId, (tx) =>
      tx.connectedRepo.findFirst({
        where: { projectId, disabledAt: null },
        select: { installationId: true, repoId: true, repoFullName: true, vcsProvider: true },
      }),
    );
    if (!repo || (repo.vcsProvider && repo.vcsProvider !== 'github')) return null;
    return repo;
  }

  /**
   * The project's enabled dev deploy target when it is GitHub Actions on
   * the connected repository (same installation and repo), else null.
   */
  private async actionsDevTarget(
    organizationId: string,
    projectId: string,
    repo: { installationId: string; repoFullName: string },
  ): Promise<{ id: string; config: Record<string, unknown> } | null> {
    const dt = await this.prisma.withTenant(organizationId, (tx) =>
      tx.deployTarget.findFirst({
        where: { projectId, kind: 'dev', disabledAt: null },
        select: { id: true, adapterId: true, config: true },
      }),
    );
    if (!dt || dt.adapterId !== 'github-actions') return null;
    const config = (dt.config ?? {}) as Record<string, unknown>;
    const sameInstallation = String(config.installationId ?? '') === repo.installationId;
    const sameRepo =
      String(config.repoFullName ?? '').toLowerCase() === repo.repoFullName.toLowerCase();
    return sameInstallation && sameRepo ? { id: dt.id, config } : null;
  }
}
