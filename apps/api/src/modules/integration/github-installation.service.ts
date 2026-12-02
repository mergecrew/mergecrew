import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { ForbiddenError } from '@mergecrew/domain';
import { isInstallationBoundToOrg } from '@mergecrew/db';
import { PrismaService } from '../../common/prisma.service.js';
import { verifyInstallGrant, type InstallGrantClaims } from './github-install-tokens.js';

const NUMERIC_ID = /^\d+$/;

export interface RemovedRepo {
  id: string;
  fullName: string | null;
}

/**
 * Org ↔ GitHub App installation bindings (`org_github_installations`).
 *
 * Bindings are written only by {@link confirmGrant}, i.e. after the
 * install callback verified with GitHub that the installing user
 * administers the installation's account, and after the same Mergecrew
 * user redeemed the resulting grant with their own session for the same
 * org.
 */
@Injectable()
export class GitHubInstallationService {
  private readonly logger = new Logger(GitHubInstallationService.name);

  constructor(private prisma: PrismaService) {}

  async isBound(organizationId: string, installationId: string): Promise<boolean> {
    return this.prisma.withTenant(organizationId, (tx) =>
      isInstallationBoundToOrg(tx, organizationId, installationId),
    );
  }

  /** Throws a 403 unless `installationId` is bound to `organizationId`. */
  async assertBound(organizationId: string, installationId: string): Promise<void> {
    if (!(await this.isBound(organizationId, installationId))) {
      throw new ForbiddenError('GitHub App installation is not connected to this organization', {
        reason: 'INSTALLATION_NOT_BOUND',
      });
    }
  }

  /**
   * Redeem an install grant for the calling user + org and persist the
   * binding. Re-installs / "configure" round-trips for an installation
   * the org already owns just refresh the account fields.
   */
  async confirmGrant(
    grantToken: string,
    caller: { userId: string; organizationId: string },
  ): Promise<InstallGrantClaims> {
    const grant = verifyInstallGrant(grantToken);
    if (!grant) throw new ForbiddenError('invalid or expired GitHub installation grant');
    if (grant.userId !== caller.userId || grant.orgId !== caller.organizationId) {
      throw new ForbiddenError('GitHub installation grant was issued to a different user or organization');
    }
    await this.bind({
      organizationId: grant.orgId,
      installationId: grant.installationId,
      accountLogin: grant.accountLogin,
      accountType: grant.accountType,
      createdByUserId: grant.userId,
    });
    return grant;
  }

  /**
   * Write an admin-verified binding. If another org holds the binding:
   *   - and its binder was admin-verified too → 409 (first verified
   *     admin wins; the owner removes the other binding by uninstalling);
   *   - otherwise (legacy / backfilled / non-admin binder) → the verified
   *     admin re-claims it, and the previous org's repo, tracker and
   *     deploy-target rows on this installation are disabled.
   */
  async bind(input: {
    organizationId: string;
    installationId: string;
    accountLogin: string | null;
    accountType: string | null;
    createdByUserId: string;
  }): Promise<{ reclaimedFrom: string | null }> {
    const now = new Date();
    // Cross-tenant lookup: RLS would hide another org's row.
    const existing = await this.prisma.withSystem((db) =>
      db.orgGithubInstallation.findUnique({ where: { installationId: input.installationId } }),
    );
    if (existing && existing.organizationId !== input.organizationId) {
      if (existing.adminVerifiedAt) {
        throw new ConflictException({
          code: 'INSTALLATION_BOUND_TO_OTHER_ORG',
          message: 'This GitHub App installation is already connected to another organization',
        });
      }
      const previousOrg = existing.organizationId;
      await this.prisma.withSystem((db) =>
        db.$transaction(async (tx) => {
          await tx.orgGithubInstallation.update({
            where: { installationId: input.installationId },
            data: {
              organizationId: input.organizationId,
              accountLogin: input.accountLogin ?? existing.accountLogin,
              accountType: input.accountType,
              createdByUserId: input.createdByUserId,
              verifiedAt: now,
              adminVerifiedAt: now,
            },
          });
          await disableRowsForInstallation(tx, {
            installationId: input.installationId,
            organizationId: previousOrg,
            reason: 'installation_reclaimed_by_admin',
            at: now,
          });
        }),
      );
      this.logger.warn(
        `installation ${input.installationId} re-claimed by a verified admin; previous org's rows disabled`,
      );
      return { reclaimedFrom: previousOrg };
    }
    try {
      await this.prisma.withTenant(input.organizationId, (tx) =>
        tx.orgGithubInstallation.upsert({
          where: { installationId: input.installationId },
          update: {
            accountLogin: input.accountLogin ?? existing?.accountLogin ?? null,
            accountType: input.accountType,
            verifiedAt: now,
            adminVerifiedAt: now,
          },
          create: {
            organizationId: input.organizationId,
            installationId: input.installationId,
            accountLogin: input.accountLogin,
            accountType: input.accountType,
            createdByUserId: input.createdByUserId,
            verifiedAt: now,
            adminVerifiedAt: now,
          },
        }),
      );
    } catch (err) {
      // Lost a race with another org binding the same id (unique
      // violation surfaces because RLS hides the other row from upsert).
      if ((err as { code?: string })?.code === 'P2002') {
        throw new ConflictException({
          code: 'INSTALLATION_BOUND_TO_OTHER_ORG',
          message: 'This GitHub App installation is already connected to another organization',
        });
      }
      throw err;
    }
    return { reclaimedFrom: null };
  }

  /**
   * Mirror GitHub `installation` webhook lifecycle events. Called only
   * after the webhook signature verified.
   */
  async handleInstallationEvent(action: string | undefined, installationId: string | undefined): Promise<void> {
    if (!installationId || !NUMERIC_ID.test(installationId)) return;
    if (action === 'deleted') {
      const r = await this.prisma.withSystem((db) =>
        db.orgGithubInstallation.deleteMany({ where: { installationId } }),
      );
      this.logger.log(`installation ${installationId} deleted on GitHub; removed ${r.count} binding(s)`);
    } else if (action === 'suspend') {
      await this.prisma.withSystem((db) =>
        db.orgGithubInstallation.updateMany({
          where: { installationId },
          data: { suspendedAt: new Date() },
        }),
      );
    } else if (action === 'unsuspend') {
      await this.prisma.withSystem((db) =>
        db.orgGithubInstallation.updateMany({
          where: { installationId },
          data: { suspendedAt: null },
        }),
      );
    }
  }

  /**
   * `installation_repositories.removed`: the App lost access to these
   * repos. Drop the connected repos (any org) that point at them through
   * this installation, plus their GitHub Issues trackers, and disable
   * GitHub Actions deploy targets on them.
   */
  async handleRepositoriesRemoved(installationId: string | undefined, removed: RemovedRepo[]): Promise<number> {
    if (!installationId || !NUMERIC_ID.test(installationId) || removed.length === 0) return 0;
    const ids = new Set(removed.map((r) => r.id).filter((id) => NUMERIC_ID.test(id)));
    const names = new Set(removed.map((r) => r.fullName?.toLowerCase()).filter((n): n is string => !!n));
    return this.prisma.withSystem((db) =>
      db.$transaction(async (tx) => {
        const repos = await tx.connectedRepo.findMany({
          where: { installationId },
          select: { id: true, projectId: true, repoId: true, repoFullName: true },
        });
        const hit = repos.filter((r) => ids.has(r.repoId) || names.has(r.repoFullName.toLowerCase()));
        if (hit.length > 0) {
          const projectIds = hit.map((r) => r.projectId);
          await tx.trackerTarget.deleteMany({ where: { projectId: { in: projectIds }, adapterId: 'github-issues' } });
          await tx.connectedRepo.deleteMany({ where: { id: { in: hit.map((r) => r.id) } } });
        }
        const targets = await tx.deployTarget.findMany({
          where: { adapterId: 'github-actions', disabledAt: null, config: { path: ['installationId'], equals: installationId } },
          select: { id: true, config: true },
        });
        const deployHits = targets.filter((t) =>
          names.has(String((t.config as { repoFullName?: unknown } | null)?.repoFullName ?? '').toLowerCase()),
        );
        if (deployHits.length > 0) {
          await tx.deployTarget.updateMany({
            where: { id: { in: deployHits.map((t) => t.id) } },
            data: { disabledAt: new Date(), disabledReason: 'repo_removed_from_installation' },
          });
        }
        this.logger.log(
          `installation ${installationId}: ${hit.length} connected repo(s) dropped, ${deployHits.length} deploy target(s) disabled after repository removal`,
        );
        return hit.length;
      }),
    );
  }

  /**
   * `repository.transferred`: the repo moved to another account, so it
   * no longer belongs to whoever connected it. Disable every connected
   * repo row for it (any org) and its GitHub Issues tracker; the new
   * owner reconnects through their own installation.
   */
  async handleRepositoryTransferred(repoId: string | undefined): Promise<number> {
    if (!repoId || !NUMERIC_ID.test(repoId)) return 0;
    const at = new Date();
    return this.prisma.withSystem((db) =>
      db.$transaction(async (tx) => {
        const repos = await tx.connectedRepo.findMany({
          where: { repoId, disabledAt: null },
          select: { id: true, projectId: true },
        });
        if (repos.length === 0) return 0;
        await tx.connectedRepo.updateMany({
          where: { id: { in: repos.map((r) => r.id) } },
          data: { disabledAt: at, disabledReason: 'repo_transferred' },
        });
        await tx.trackerTarget.updateMany({
          where: { projectId: { in: repos.map((r) => r.projectId) }, adapterId: 'github-issues' },
          data: { disabledAt: at, disabledReason: 'repo_transferred' },
        });
        this.logger.log(`repository ${repoId} transferred; disabled ${repos.length} connected repo(s)`);
        return repos.length;
      }),
    );
  }

  /**
   * `installation_target.renamed`: the account the App is installed on
   * changed its login. Keep the binding's `accountLogin` current (used by
   * the admin check on re-install).
   */
  async handleInstallationTargetRenamed(installationId: string | undefined, login: string | undefined): Promise<void> {
    if (!installationId || !NUMERIC_ID.test(installationId) || !login) return;
    await this.prisma.withSystem((db) =>
      db.orgGithubInstallation.updateMany({ where: { installationId }, data: { accountLogin: login } }),
    );
  }
}

/** Disable an org's rows that use `installationId` (re-claim). */
async function disableRowsForInstallation(
  tx: any,
  opts: { installationId: string; organizationId: string; reason: string; at: Date },
): Promise<void> {
  const { installationId, organizationId, reason, at } = opts;
  const repos: Array<{ projectId: string }> = await tx.connectedRepo.findMany({
    where: { installationId, organizationId },
    select: { projectId: true },
  });
  await tx.connectedRepo.updateMany({
    where: { installationId, organizationId },
    data: { disabledAt: at, disabledReason: reason },
  });
  if (repos.length > 0) {
    await tx.trackerTarget.updateMany({
      where: { organizationId, projectId: { in: repos.map((r) => r.projectId) }, adapterId: 'github-issues' },
      data: { disabledAt: at, disabledReason: reason },
    });
  }
  await tx.deployTarget.updateMany({
    where: { organizationId, adapterId: 'github-actions', config: { path: ['installationId'], equals: installationId } },
    data: { disabledAt: at, disabledReason: reason },
  });
}
