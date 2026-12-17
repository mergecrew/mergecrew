import { Injectable, Logger } from '@nestjs/common';
import {
  AutoPromoteRule,
  ForbiddenError,
  GraphProfile,
  NotFoundError,
  ValidationError,
  findStockLifecycleTemplate,
  isTrustedOrgId,
  isValidApprovalLabel,
  isValidIssueLabel,
  MAX_ISSUES_PER_RUN_LIMIT,
  PRIORITY_ENTRY_MAX,
  PRIORITY_ORDER_MAX,
  priorityOrderOrDefault,
  DEFAULT_APPROVAL_LABEL,
  DEFAULT_PROPOSED_LABEL,
  DEFAULT_IN_PROGRESS_LABEL,
  DEFAULT_NEEDS_OWNER_LABEL,
  usesOperatorDeployCredentials,
  parseAndValidateGraphYaml,
  ConflictError,
  normalizeSlug,
  slugProblem,
  type AutoPromoteRule as AutoPromoteRuleType,
} from '@mergecrew/domain';
import { GitHubIssuesProvider, type TrackerProvider } from '@mergecrew/adapters-tracker';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { CryptoService } from '../../common/crypto.service.js';
import { isDevAutoLoginEnabled } from '../../common/secrets.js';
import { TelemetryService } from '../../common/telemetry.service.js';
import { EventlogService } from '../../common/eventlog.service.js';
import { defaultConfig } from '@mergecrew/config-yaml';
import { DEMO_PROJECT_SLUG, isInstallationBoundToOrg, sameRepoFullName } from '@mergecrew/db';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { demoModeEnabled, manualRepoAllowed } from '../integration/github-app-setup.js';
import { projectRunReadiness } from '../../common/run-readiness.js';
import { scheduleTimezone } from './schedule-timezone.js';

const PAUSE_REASON_MAX = 500;

function projectSlugTaken(slug: string): ConflictError {
  return new ConflictError(
    `The project slug "${slug}" is already used in this organization. Pick another slug.`,
    { field: 'slug', slug },
  );
}

const TRACKER_TOKEN_SECRET = 'TRACKER_TOKEN';
const SUPPORTED_TRACKERS = ['github-issues'] as const;
type TrackerAdapterId = (typeof SUPPORTED_TRACKERS)[number];

/**
 * Trackers that can't be saved: runs don't use them yet. Linear only
 * half worked (the team was ignored, filed issues got no label and no
 * duplicate check, its webhooks were dropped); the adapter stays in
 * `@mergecrew/adapters-tracker` for a later fix.
 */
const TRACKERS_NOT_RUN = new Map<string, string>([['linear', 'Linear']]);

function trackerNotSupported(adapterId: string): ValidationError | null {
  const label = TRACKERS_NOT_RUN.get(adapterId);
  if (!label) return null;
  return new ValidationError(
    `${label} isn't supported as an issue tracker yet; use GitHub Issues`,
    {
      field: 'adapterId',
      reason: 'TRACKER_ADAPTER_NOT_SUPPORTED',
    },
  );
}

/** Adapter ids that match the telemetry `integration.connected` provider enum. */
const TELEMETRY_DEPLOY_PROVIDERS = new Set<string>([
  'github-actions',
  'vercel',
  'netlify',
  'aws-direct',
  'fly',
  'render',
  'railway',
]);

/**
 * Deploy adapters that can't be saved as a target: the runner has no
 * path that deploys through them (#1071).
 */
const DEPLOY_ADAPTERS_NOT_RUN = new Set<string>(['fly', 'railway']);

const ERROR_TRACKER_TOKEN_SECRET = 'ERROR_TRACKER_TOKEN';
const SUPPORTED_ERROR_TRACKERS = ['sentry'] as const;
type ErrorTrackerAdapterId = (typeof SUPPORTED_ERROR_TRACKERS)[number];

function isPlausibleCron(s: string): boolean {
  const parts = s.trim().split(/\s+/);
  return parts.length === 5 || parts.length === 6;
}

// Default auto-applied template for new projects (#480, flipped for the
// roster restoration in #515). `roster` ships the full Discovery → PM →
// Implementation → QA → Deploy → Observation lifecycle. Operators who
// want the simpler 3-agent loop can still pick `generic-careful` or any
// stack-specific careful template from the picker.
const DEFAULT_STOCK_TEMPLATE_ID = 'roster';

/**
 * The `'manual'` placeholder installation (no GitHub App) is a local-dev
 * convenience only. Outside dev mode every installation id must be bound
 * to the calling org via the install flow. Same resolution as the web
 * tier's `isDevAutoLogin()`: MERGECREW_DEV_AUTO_LOGIN wins when set,
 * otherwise dev mode means NODE_ENV !== 'production'. In production dev
 * mode also needs the explicit override (see common/secrets.ts). Demo
 * mode refuses it too (`manualRepoAllowed`).
 */
export function isDevMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDevAutoLoginEnabled(env);
}

@Injectable()
export class ProjectService {
  private readonly logger = new Logger(ProjectService.name);

  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private crypto: CryptoService,
    private telemetry: TelemetryService,
    private eventlogSvc: EventlogService,
  ) {}

  async list() {
    const t = this.tenant.require();
    return this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findMany({
        where: { organizationId: t.organizationId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  async create(input: { name: string; slug: string }) {
    const t = this.tenant.require();
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name) throw new ValidationError('Enter a project name.', { field: 'name' });
    const slug = normalizeSlug(typeof input?.slug === 'string' ? input.slug : '');
    const problem = slugProblem('project', slug);
    if (problem) throw new ValidationError(problem, { field: 'slug', slug });
    // The demo project's slug is kept for the demo, so it can still be
    // added to this org later.
    if (slug === DEMO_PROJECT_SLUG) {
      throw new ValidationError(`"${slug}" is reserved for the demo project. Pick another project slug.`, {
        field: 'slug',
        slug,
      });
    }
    // Slugs are unique per org, deleted projects included.
    const existing = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({
        where: { organizationId: t.organizationId, slug },
        select: { id: true },
      }),
    );
    if (existing) throw projectSlugTaken(slug);
    let project;
    try {
      project = await this.prisma.withTenant(t.organizationId, (tx) =>
        tx.project.create({
          data: {
            organizationId: t.organizationId,
            slug,
            name,
          },
        }),
      );
    } catch (err) {
      // Lost a race with another create for the same slug.
      if ((err as { code?: unknown } | null)?.code === 'P2002') throw projectSlugTaken(slug);
      throw err;
    }

    // Seed an initial Lifecycle. If the org has a default template, use it;
    // otherwise fall back to the built-in default config. v1 always carries
    // the `default-bootstrap` name (#480) so the audit chain reads cleanly
    // when the operator later applies a stock template or hand-edits.
    const orgTemplate = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.orgLifecycleTemplate.findFirst({
        where: { organizationId: t.organizationId, name: 'default' },
      }),
    );
    const parsed = orgTemplate ? orgTemplate.parsed : (defaultConfig() as any);
    const sourceYaml = orgTemplate?.sourceYaml ?? '';
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.lifecycle.create({
        data: {
          organizationId: t.organizationId,
          projectId: project.id,
          version: 1,
          sourceYaml,
          parsed,
          name: 'default-bootstrap',
        },
      }),
    );

    // Auto-apply the default stock template as v2 (#480). Removes the
    // wizard's old "pick a template" friction — every new project
    // starts in a known-good multi-agent state. Only fires when the
    // org doesn't have its own `default` template (that one's
    // already the right choice). Best-effort: if the stock template
    // catalogue can't be resolved, we skip and leave v1 in place.
    if (!orgTemplate) {
      const stock = findStockLifecycleTemplate(DEFAULT_STOCK_TEMPLATE_ID);
      if (stock) {
        try {
          await this.prisma.withTenant(t.organizationId, (tx) =>
            tx.lifecycle.create({
              data: {
                organizationId: t.organizationId,
                projectId: project.id,
                version: 2,
                sourceYaml: stock.sourceYaml,
                parsed: stock.parsed as any,
                name: stock.id,
              },
            }),
          );
        } catch (err) {
          this.logger.warn(
            { projectId: project.id, templateId: stock.id, err: (err as Error).message },
            'create: default lifecycle template auto-apply failed; v1 bootstrap left in place',
          );
        }
      }
    }

    // Default schedule: weekdays at 08:00 in the org's timezone.
    await this.prisma.withTenant(t.organizationId, async (tx) => {
      const org = await tx.organization.findUnique({
        where: { id: t.organizationId },
        select: { timezone: true },
      });
      return tx.schedule.create({
        data: {
          organizationId: t.organizationId,
          projectId: project.id,
          cron: '0 8 * * 1-5',
          timezone: scheduleTimezone(org?.timezone),
          enabled: true,
        },
      });
    });

    // New projects always start paused (#229) — no repo, no deploy
    // target yet. The `paused` field lets us measure onboarding
    // completion rate over time without recording which projects.
    void this.telemetry.emit(t.organizationId, 'project.created', { paused: true });
    return project;
  }

  async detail(slug: string) {
    const t = this.tenant.require();
    const p = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({
        where: { organizationId: t.organizationId, slug, deletedAt: null },
        include: { connectedRepo: true, deployTargets: true },
      }),
    );
    if (!p) throw new NotFoundError();
    return p;
  }

  /**
   * Project detail plus its run readiness: whether runs can start and
   * every reason they can't. The sidebar status, the Status tile and the
   * "Run now" button all read `readiness`, so they agree.
   */
  async detailWithReadiness(slug: string) {
    const t = this.tenant.require();
    const p = await this.detail(slug);
    const readiness = await projectRunReadiness(this.prisma, t.organizationId, p.id);
    return { ...p, readiness };
  }

  async getById(id: string) {
    const t = this.tenant.require();
    const p = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({ where: { id, organizationId: t.organizationId } }),
    );
    if (!p) throw new NotFoundError();
    return p;
  }

  async update(
    slug: string,
    patch: {
      name?: string;
      description?: string | null;
      archived?: boolean;
      dryRun?: boolean;
      maxFilesChanged?: number;
      maxLinesChanged?: number;
      deniedPaths?: string[];
      autoMergeThreshold?: number;
      autoMergePullRequests?: boolean;
      sensitivePaths?: string[];
      graphProfile?: GraphProfile;
      graphYaml?: string | null;
      egressAllowlist?: string[] | null;
    },
  ) {
    const project = await this.detail(slug);
    const data: {
      name?: string;
      description?: string | null;
      archivedAt?: Date | null;
      dryRun?: boolean;
      maxFilesChanged?: number;
      maxLinesChanged?: number;
      deniedPaths?: any;
      autoMergeThreshold?: number;
      autoMergePullRequests?: boolean;
      sensitivePaths?: any;
      graphProfile?: string;
      graphYaml?: string | null;
      egressAllowlist?: any;
    } = {};
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new ValidationError('name cannot be empty');
      data.name = trimmed;
    }
    if (patch.description !== undefined) {
      data.description = patch.description === null ? null : patch.description.trim() || null;
    }
    if (patch.archived !== undefined) {
      data.archivedAt = patch.archived ? new Date() : null;
    }
    if (patch.dryRun !== undefined) {
      data.dryRun = Boolean(patch.dryRun);
    }
    if (patch.maxFilesChanged !== undefined) {
      if (!Number.isInteger(patch.maxFilesChanged) || patch.maxFilesChanged < 1) {
        throw new ValidationError('maxFilesChanged must be a positive integer');
      }
      data.maxFilesChanged = patch.maxFilesChanged;
    }
    if (patch.maxLinesChanged !== undefined) {
      if (!Number.isInteger(patch.maxLinesChanged) || patch.maxLinesChanged < 1) {
        throw new ValidationError('maxLinesChanged must be a positive integer');
      }
      data.maxLinesChanged = patch.maxLinesChanged;
    }
    if (patch.deniedPaths !== undefined) {
      if (!Array.isArray(patch.deniedPaths) || patch.deniedPaths.some((p) => typeof p !== 'string' || !p.trim())) {
        throw new ValidationError('deniedPaths must be an array of non-empty glob strings');
      }
      data.deniedPaths = patch.deniedPaths.map((p) => p.trim());
    }
    if (patch.autoMergeThreshold !== undefined) {
      if (!Number.isInteger(patch.autoMergeThreshold) || patch.autoMergeThreshold < 0) {
        throw new ValidationError('autoMergeThreshold must be a non-negative integer');
      }
      data.autoMergeThreshold = patch.autoMergeThreshold;
    }
    if (patch.autoMergePullRequests !== undefined) {
      if (typeof patch.autoMergePullRequests !== 'boolean') {
        throw new ValidationError('autoMergePullRequests must be a boolean');
      }
      data.autoMergePullRequests = patch.autoMergePullRequests;
    }
    if (patch.sensitivePaths !== undefined) {
      if (!Array.isArray(patch.sensitivePaths) || patch.sensitivePaths.some((p) => typeof p !== 'string' || !p.trim())) {
        throw new ValidationError('sensitivePaths must be an array of non-empty glob strings');
      }
      data.sensitivePaths = patch.sensitivePaths.map((p) => p.trim());
    }
    if (patch.graphProfile !== undefined) {
      if (!GraphProfile.safeParse(patch.graphProfile).success) {
        throw new ValidationError(`graphProfile must be 'fast', 'careful', 'roster', or 'custom'`);
      }
      data.graphProfile = patch.graphProfile;
    }
    if (patch.graphYaml !== undefined) {
      if (patch.graphYaml === null || patch.graphYaml.trim() === '') {
        data.graphYaml = null;
      } else {
        try {
          parseAndValidateGraphYaml(patch.graphYaml);
        } catch (err) {
          throw new ValidationError((err as Error).message);
        }
        data.graphYaml = patch.graphYaml;
      }
    }
    // Egress allowlist (#10 / #576 surface). `null` clears the column
    // (back-compat default — no restriction). An empty array means
    // "block all outbound HTTP" — operators flip there to explicitly
    // lock down. Otherwise validate each pattern is a non-empty string
    // before storing.
    if (patch.egressAllowlist !== undefined) {
      if (patch.egressAllowlist === null) {
        data.egressAllowlist = null;
      } else {
        if (!Array.isArray(patch.egressAllowlist)) {
          throw new ValidationError('egressAllowlist must be an array of host patterns or null');
        }
        const normalized = patch.egressAllowlist
          .map((p) => (typeof p === 'string' ? p.trim() : ''))
          .filter((p) => p.length > 0);
        if (normalized.length !== patch.egressAllowlist.length) {
          throw new ValidationError(
            'egressAllowlist entries must be non-empty host patterns (e.g. "api.github.com", "*.pypi.org", "*")',
          );
        }
        data.egressAllowlist = normalized;
      }
    }
    // Cross-field check: 'custom' profile requires graphYaml to be set
    // (either pre-existing or in this same PATCH).
    const finalProfile = data.graphProfile ?? project.graphProfile;
    const finalYaml = data.graphYaml ?? project.graphYaml;
    if (finalProfile === 'custom' && !finalYaml) {
      throw new ValidationError(`graphProfile='custom' requires a non-empty graphYaml`);
    }
    const updated = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.project.update({ where: { id: project.id, organizationId: project.organizationId }, data }),
    );
    await this.auditGuardrailChange(project, data);
    return updated;
  }

  /**
   * Blast-radius limits decide what agents may push, so every change to
   * them (settings form, or "Raise the limit" on a blocked changeset) is
   * audited with the old and new values.
   */
  private async auditGuardrailChange(
    before: {
      id: string;
      slug: string;
      organizationId: string;
      maxFilesChanged?: number;
      maxLinesChanged?: number;
      deniedPaths?: unknown;
    },
    data: { maxFilesChanged?: number; maxLinesChanged?: number; deniedPaths?: unknown },
  ): Promise<void> {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (data.maxFilesChanged !== undefined && data.maxFilesChanged !== before.maxFilesChanged) {
      changes.maxFilesChanged = { from: before.maxFilesChanged ?? null, to: data.maxFilesChanged };
    }
    if (data.maxLinesChanged !== undefined && data.maxLinesChanged !== before.maxLinesChanged) {
      changes.maxLinesChanged = { from: before.maxLinesChanged ?? null, to: data.maxLinesChanged };
    }
    if (
      data.deniedPaths !== undefined &&
      JSON.stringify(data.deniedPaths) !== JSON.stringify(before.deniedPaths ?? null)
    ) {
      changes.deniedPaths = { from: before.deniedPaths ?? null, to: data.deniedPaths };
    }
    if (Object.keys(changes).length === 0) return;
    const t = this.tenant.require();
    await this.prisma.withTenant(before.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: before.organizationId,
          actorUserId: t.userId,
          action: 'project.guardrails.updated',
          target: { projectId: before.id, projectSlug: before.slug },
          metadata: changes as any,
        },
      }),
    );
  }

  async connectRepo(slug: string, input: {
    installationId: string;
    repoId: string;
    repoFullName: string;
    defaultBranch: string;
    basePrBranch?: string | null;
  }) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(input.repoFullName)) {
      throw new ValidationError('repoFullName must be "owner/repo"');
    }
    // Normalize: empty / whitespace-only collapses to null so the read
    // path can coalesce to defaultBranch without a trailing-space gotcha (#469).
    const basePrBranch = input.basePrBranch?.trim() ? input.basePrBranch.trim() : null;
    const project = await this.detail(slug);
    // The repo identity that gets stored. For a real installation it
    // comes from GitHub (the installation's own repo list), never from
    // the client, so a caller can only connect repos the App was granted
    // on an installation their org owns.
    let repo: { repoId: string; repoFullName: string; defaultBranch: string };
    if (input.installationId === 'manual') {
      if (!manualRepoAllowed()) {
        // In demo mode a typed repo would complete the setup step, and
        // every run would still be canned output with no pull request.
        throw new ForbiddenError(
          demoModeEnabled()
            ? 'a GitHub App installation is required to connect a repository: demo mode is on, so runs here return canned output and never open pull requests'
            : 'a GitHub App installation is required to connect a repository',
          { reason: 'MANUAL_REPO_REFUSED' },
        );
      }
      repo = { repoId: input.repoId, repoFullName: input.repoFullName, defaultBranch: input.defaultBranch };
    } else {
      if (!/^\d+$/.test(input.installationId)) {
        throw new ValidationError('installationId must be a numeric string');
      }
      await this.assertInstallationBound(project.organizationId, input.installationId);
      repo = await this.resolveInstallationRepo(project.organizationId, input.installationId, input);
    }
    const result = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.connectedRepo.upsert({
        where: { projectId: project.id },
        update: {
          installationId: input.installationId,
          repoId: repo.repoId,
          repoFullName: repo.repoFullName,
          defaultBranch: repo.defaultBranch,
          basePrBranch,
          disabledAt: null,
          disabledReason: null,
        },
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          vcsProvider: 'github',
          installationId: input.installationId,
          repoId: repo.repoId,
          repoFullName: repo.repoFullName,
          defaultBranch: repo.defaultBranch,
          basePrBranch,
        },
      }),
    );
    // Auto-wire GitHub Issues as the project tracker (#550). The
    // Discovery and BugTriage agents both call `tracker.list_issues`
    // on every run; without a tracker target the call errors out and
    // the run carries a red dot for every step. The GH App
    // installation already grants Issues read/write, so this is a
    // pure cost-free upgrade for the operator — they can switch to
    // Linear or another tracker in project settings later.
    //
    // We skip the auto-wire if a different tracker is already
    // configured (e.g. a Linear setup we don't want to clobber). The
    // runner mints a fresh installation token at step time via the
    // GH App credentials, so no TRACKER_TOKEN secret is needed here.
    await this.prisma.withTenant(project.organizationId, async (tx) => {
      const existing = await tx.trackerTarget.findUnique({
        where: { projectId: project.id },
      });
      if (existing && existing.adapterId !== 'github-issues') {
        return;
      }
      await tx.trackerTarget.upsert({
        where: { projectId: project.id },
        update: {
          adapterId: 'github-issues',
          // Keep the configured intake / issue-backlog settings across
          // reconnects.
          config: {
            repoFullName: repo.repoFullName,
            ...keptIssueSettings(existing?.config),
          } as any,
          disabledAt: null,
          disabledReason: null,
        },
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          adapterId: 'github-issues',
          config: { repoFullName: repo.repoFullName } as any,
        },
      });
    });
    void this.telemetry.emit(project.organizationId, 'integration.connected', {
      provider: 'github',
    });
    return result;
  }

  async disconnectRepo(slug: string) {
    const project = await this.detail(slug);
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.connectedRepo.deleteMany({ where: { projectId: project.id } }),
    );
  }

  /**
   * Returns the repos accessible to the given GitHub App installation
   * (#184). Used by the BFF after a fresh install to populate a repo
   * dropdown so the user doesn't have to retype names. Falls back to an
   * empty list when GITHUB_APP_ID/GITHUB_APP_PRIVATE_KEY aren't set —
   * the caller's UI degrades to a free-text input in that case.
   */
  async listInstallationRepos(installationId: string) {
    const t = this.tenant.require();
    // Lazy-import so the API doesn't pull execa-via-adapters-vcs into the
    // module graph until a request actually needs it.
    const { getGitHubAppCredentials } = await import('@mergecrew/adapters-vcs');
    const creds = getGitHubAppCredentials();
    if (!creds) {
      return [];
    }
    if (!installationId || !/^\d+$/.test(installationId)) {
      throw new ValidationError('installationId must be a numeric string');
    }
    await this.assertInstallationBound(t.organizationId, installationId);
    const gh = githubProviderForOrg(this.prisma, t.organizationId, creds);
    return gh.listInstallationRepos(installationId);
  }

  /**
   * Look the requested repo up in the installation's own repo list
   * (GitHub App API) and return GitHub's identity for it. 403 when the
   * installation doesn't grant the App access to that repo. Matches on
   * the numeric repo id when the client sent one (stable across
   * renames), otherwise on `owner/name`, case-insensitively.
   */
  private async resolveInstallationRepo(
    organizationId: string,
    installationId: string,
    input: { repoId?: string; repoFullName: string },
  ): Promise<{ repoId: string; repoFullName: string; defaultBranch: string }> {
    const { getGitHubAppCredentials } = await import('@mergecrew/adapters-vcs');
    const creds = getGitHubAppCredentials();
    if (!creds) {
      throw new ValidationError('GitHub App is not configured on this server; cannot verify the repository');
    }
    const gh = githubProviderForOrg(this.prisma, organizationId, creds);
    const repos = await gh.listInstallationRepos(installationId);
    const byId = input.repoId && /^\d+$/.test(input.repoId) ? repos.find((r) => r.repoId === input.repoId) : undefined;
    const match = byId ?? repos.find((r) => sameRepoFullName(r.repoFullName, input.repoFullName));
    if (!match) {
      throw new ForbiddenError('repository is not accessible to this GitHub App installation', {
        reason: 'REPO_NOT_IN_INSTALLATION',
      });
    }
    return { repoId: match.repoId, repoFullName: match.repoFullName, defaultBranch: match.defaultBranch };
  }

  /** 403 unless the GitHub App installation is bound to `organizationId`. */
  private async assertInstallationBound(organizationId: string, installationId: string): Promise<void> {
    const ok = await this.prisma.withTenant(organizationId, (tx) =>
      isInstallationBoundToOrg(tx, organizationId, installationId),
    );
    if (!ok) {
      throw new ForbiddenError('GitHub App installation is not connected to this organization', {
        reason: 'INSTALLATION_NOT_BOUND',
      });
    }
  }

  async listDeployTargets(slug: string) {
    const project = await this.detail(slug);
    return this.prisma.withTenant(project.organizationId, (tx) =>
      tx.deployTarget.findMany({ where: { projectId: project.id } }),
    );
  }

  /**
   * Whether this org may save the deploy adapters that use the operator's
   * credentials (see `upsertDeployTarget`), so the web picker offers only
   * adapters a save accepts.
   */
  operatorDeployAdaptersAllowed(): boolean {
    return isTrustedOrgId(this.tenant.require().organizationId);
  }

  async deleteDeployTarget(slug: string, kind: 'dev' | 'staging' | 'prod') {
    const project = await this.detail(slug);
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.deployTarget.deleteMany({ where: { projectId: project.id, kind } }),
    );
  }

  async upsertDeployTarget(slug: string, input: {
    kind: 'dev' | 'staging' | 'prod';
    adapterId: string;
    config: Record<string, unknown>;
  }) {
    if (DEPLOY_ADAPTERS_NOT_RUN.has(input.adapterId)) {
      // Adapters exist for these but runs never deploy through them, so
      // a saved target would silently do nothing. Rows saved earlier stay
      // readable; saving again needs another adapter.
      throw new ValidationError(
        `deploy adapter ${input.adapterId} isn't supported by runs yet; use External CI/CD or GitHub Actions (for example a workflow that runs your provider's deploy)`,
        { field: 'adapterId', reason: 'DEPLOY_ADAPTER_NOT_SUPPORTED' },
      );
    }
    const project = await this.detail(slug);
    if (input.adapterId === 'github-actions') {
      // The GitHub Actions adapter mints installation tokens from the
      // config's own installationId — same binding rule as connect-repo.
      const installationId = String((input.config as { installationId?: unknown })?.installationId ?? '');
      await this.assertInstallationBound(project.organizationId, installationId);
    }
    if (usesOperatorDeployCredentials(input.adapterId) && !isTrustedOrgId(project.organizationId)) {
      // These adapters deploy with the operator's own credentials (env
      // tokens / AWS credential chain); there is no per-tenant credential
      // for them yet, so only trusted orgs may point them at a target.
      throw new ForbiddenError(
        `deploy adapter ${input.adapterId} is not available for this organization; use github-actions or external-ci`,
        { reason: 'DEPLOY_ADAPTER_REQUIRES_TRUSTED_ORG' },
      );
    }
    const result = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.deployTarget.upsert({
        where: { projectId_kind: { projectId: project.id, kind: input.kind } },
        update: { adapterId: input.adapterId, config: input.config as any, disabledAt: null, disabledReason: null },
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          kind: input.kind,
          adapterId: input.adapterId,
          config: input.config as any,
        },
      }),
    );
    // Telemetry's `provider` enum is the union of every adapter id we
    // ship — see packages/telemetry/src/events.ts. Only emit when the
    // adapterId is in the enum so a future custom adapter doesn't
    // smuggle an undocumented value into the event stream.
    if (TELEMETRY_DEPLOY_PROVIDERS.has(input.adapterId)) {
      void this.telemetry.emit(project.organizationId, 'integration.connected', {
        provider: input.adapterId,
      });
    }
    return result;
  }

  async listSecrets(slug: string) {
    const project = await this.detail(slug);
    const rows = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.findMany({ where: { projectId: project.id } }),
    );
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt }));
  }

  async setSecret(slug: string, name: string, value: string) {
    if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
      throw new ValidationError('secret name must be UPPER_SNAKE');
    }
    const project = await this.detail(slug);
    const ciphertext = this.crypto.encrypt(value);
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.upsert({
        where: { projectId_name: { projectId: project.id, name } },
        update: { ciphertext },
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          name,
          ciphertext,
        },
      }),
    );
  }

  async deleteSecret(slug: string, name: string) {
    const project = await this.detail(slug);
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.delete({ where: { projectId_name: { projectId: project.id, name } } }),
    );
  }

  async getSecretPlaintext(projectId: string, name: string): Promise<string | null> {
    const t = this.tenant.require();
    const r = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.projectSecret.findFirst({ where: { projectId, name } }),
    );
    if (!r) return null;
    return this.crypto.decrypt(r.ciphertext);
  }

  async getTracker(slug: string) {
    const project = await this.detail(slug);
    const target = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.trackerTarget.findUnique({ where: { projectId: project.id } }),
    );
    if (!target) return null;
    const tokenSecret = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.findFirst({
        where: { projectId: project.id, name: TRACKER_TOKEN_SECRET },
      }),
    );
    return {
      id: target.id,
      adapterId: target.adapterId,
      config: target.config,
      hasToken: tokenSecret !== null,
      createdAt: target.createdAt,
      updatedAt: target.updatedAt,
    };
  }

  async upsertTracker(slug: string, input: {
    adapterId: string;
    config: Record<string, unknown>;
    token?: string;
  }) {
    // A Linear row saved earlier stays readable; saving again needs
    // GitHub Issues.
    const notSupported = trackerNotSupported(input.adapterId);
    if (notSupported) throw notSupported;
    if (!SUPPORTED_TRACKERS.includes(input.adapterId as TrackerAdapterId)) {
      throw new ValidationError(`unsupported tracker adapter: ${input.adapterId}`);
    }
    const project = await this.detail(slug);
    if (input.adapterId === 'github-issues') {
      const repo = (input.config?.repoFullName as string | undefined) ?? '';
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
        throw new ValidationError('github-issues requires config.repoFullName as "owner/repo"');
      }
      // GitHub Issues may only target the project's connected repo: the
      // runner acts on it with the org's App installation token, and a
      // project must not be pointed at a repo another org owns.
      const connected = await this.prisma.withTenant(project.organizationId, (tx) =>
        tx.connectedRepo.findUnique({ where: { projectId: project.id } }),
      );
      if (!connected) {
        throw new ValidationError('connect a repository before configuring GitHub Issues');
      }
      if (!sameRepoFullName(repo, connected.repoFullName)) {
        throw new ForbiddenError(
          `github-issues can only track the project's connected repository (${connected.repoFullName})`,
          { reason: 'TRACKER_REPO_NOT_CONNECTED_REPO' },
        );
      }
      // Trusted-only intake approval label (blank → default
      // `mergecrew:ready`).
      const rawLabel = input.config?.approvalLabel;
      let approvalLabel: string | undefined;
      if (rawLabel !== undefined && rawLabel !== null && String(rawLabel).trim() !== '') {
        if (!isValidApprovalLabel(rawLabel)) {
          throw new ValidationError('approvalLabel must be a GitHub label name (1–50 characters, no commas)');
        }
        approvalLabel = String(rawLabel).trim();
      }
      const issueSettings = parseIssueBacklogSettings(input.config, approvalLabel);
      const {
        approvalLabel: _drop,
        proposedLabel: _p,
        inProgressLabel: _ip,
        needsOwnerLabel: _no,
        autoQueueMaintainerIssues: _a,
        queueBacklogIssues: _qb,
        maxIssuesPerRun: _m,
        priorityOrder: _po,
        ...rest
      } = input.config;
      // Store GitHub's canonical casing.
      input = {
        ...input,
        config: {
          ...rest,
          repoFullName: connected.repoFullName,
          ...(approvalLabel ? { approvalLabel } : {}),
          ...issueSettings,
        },
      };
    }
    const previous = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.trackerTarget.findUnique({ where: { projectId: project.id } }),
    );
    const target = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.trackerTarget.upsert({
        where: { projectId: project.id },
        update: { adapterId: input.adapterId, config: input.config as any, disabledAt: null, disabledReason: null },
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          adapterId: input.adapterId,
          config: input.config as any,
        },
      }),
    );
    if (input.token && input.token.length > 0) {
      await this.setSecret(slug, TRACKER_TOKEN_SECRET, input.token);
    } else if (previous && previous.adapterId !== input.adapterId) {
      // The stored token belongs to the previous tracker (e.g. a Linear
      // API key); never send it to GitHub. GitHub Issues then uses the
      // GitHub App.
      await this.prisma.withTenant(project.organizationId, (tx) =>
        tx.projectSecret.deleteMany({
          where: { projectId: project.id, name: TRACKER_TOKEN_SECRET },
        }),
      );
    }
    void this.telemetry.emit(project.organizationId, 'integration.connected', {
      provider: input.adapterId,
    });
    return target;
  }

  async deleteTracker(slug: string) {
    const project = await this.detail(slug);
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.trackerTarget.deleteMany({ where: { projectId: project.id } }),
    );
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.deleteMany({
        where: { projectId: project.id, name: TRACKER_TOKEN_SECRET },
      }),
    );
  }

  /**
   * Build a TrackerProvider for the project, or return null if not configured.
   * Used by the API's "test connection" endpoint. Throws for a tracker
   * runs don't support (Linear).
   */
  async buildTrackerProvider(projectId: string): Promise<TrackerProvider | null> {
    const t = this.tenant.require();
    const target = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.trackerTarget.findUnique({ where: { projectId } }),
    );
    if (!target) return null;
    const notSupported = trackerNotSupported(target.adapterId);
    if (notSupported) throw notSupported;
    if (target.adapterId !== 'github-issues') return null;
    const repoFullName = (target.config as any)?.repoFullName ?? '';
    // Like runs: without a stored TRACKER_TOKEN, use the GitHub App.
    const token =
      (await this.getSecretPlaintext(projectId, TRACKER_TOKEN_SECRET)) ??
      (await this.trackerInstallationToken(t.organizationId, projectId, repoFullName));
    if (!token) return null;
    return new GitHubIssuesProvider({
      installationToken: token,
      repoFullName,
      approvalLabel: (target.config as any)?.approvalLabel ?? null,
    });
  }

  /**
   * A GitHub App installation token for a github-issues tracker, the way
   * the runner mints one: only for the connected repository, scoped to
   * it and to issues. Null when the App isn't configured or the tracker
   * names another repository.
   */
  private async trackerInstallationToken(
    organizationId: string,
    projectId: string,
    repoFullName: string,
  ): Promise<string | null> {
    const { getGitHubAppCredentials } = await import('@mergecrew/adapters-vcs');
    const creds = getGitHubAppCredentials();
    if (!creds) return null;
    const repo = await this.prisma.withTenant(organizationId, (tx) =>
      tx.connectedRepo.findFirst({ where: { projectId, disabledAt: null } }),
    );
    if (!repo || !sameRepoFullName(repo.repoFullName, repoFullName)) return null;
    const gh = githubProviderForOrg(this.prisma, organizationId, creds);
    return gh.getInstallationToken(repo.installationId, {
      repoId: repo.repoId ?? undefined,
      repoFullName: repo.repoFullName,
      permissions: { issues: 'read', metadata: 'read' },
    });
  }

  // ── Error tracker (Sentry, etc.) ─────────────────────────────────────────

  async getErrorTarget(slug: string) {
    const project = await this.detail(slug);
    const target = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.errorTarget.findUnique({ where: { projectId: project.id } }),
    );
    if (!target) return null;
    const tokenSecret = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.findFirst({
        where: { projectId: project.id, name: ERROR_TRACKER_TOKEN_SECRET },
      }),
    );
    return {
      id: target.id,
      adapterId: target.adapterId,
      config: target.config,
      hasToken: tokenSecret !== null,
      createdAt: target.createdAt,
      updatedAt: target.updatedAt,
    };
  }

  async upsertErrorTarget(slug: string, input: {
    adapterId: string;
    config: Record<string, unknown>;
    token?: string;
  }) {
    if (!SUPPORTED_ERROR_TRACKERS.includes(input.adapterId as ErrorTrackerAdapterId)) {
      throw new ValidationError(`unsupported error tracker adapter: ${input.adapterId}`);
    }
    const project = await this.detail(slug);
    if (input.adapterId === 'sentry') {
      const org = (input.config?.org as string | undefined) ?? '';
      const proj = (input.config?.project as string | undefined) ?? '';
      if (!/^[A-Za-z0-9._-]+$/.test(org) || !/^[A-Za-z0-9._-]+$/.test(proj)) {
        throw new ValidationError('sentry requires config.org and config.project slugs');
      }
      // Inbound Sentry webhooks are routed by `sentryProjectId`, which
      // is only ever set here, from Sentry's answer to the tenant's own
      // token. A client-supplied value is discarded.
      const { sentryProjectId: _ignored, ...config } = input.config;
      const token =
        input.token && input.token.length > 0
          ? input.token
          : await this.getSecretPlaintext(project.id, ERROR_TRACKER_TOKEN_SECRET);
      if (token) {
        config.sentryProjectId = await this.verifySentryProject(org, proj, token);
      }
      input = { ...input, config };
    }
    const target = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.errorTarget.upsert({
        where: { projectId: project.id },
        update: { adapterId: input.adapterId, config: input.config as any },
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          adapterId: input.adapterId,
          config: input.config as any,
        },
      }),
    );
    if (input.token && input.token.length > 0) {
      await this.setSecret(slug, ERROR_TRACKER_TOKEN_SECRET, input.token);
    }
    void this.telemetry.emit(project.organizationId, 'integration.connected', {
      provider: input.adapterId,
    });
    return target;
  }

  /** Overridable in tests. */
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  /**
   * Prove the tenant's Sentry token can read `org/project` and return
   * Sentry's numeric project id (what inbound webhooks are routed by).
   */
  private async verifySentryProject(org: string, project: string, token: string): Promise<string> {
    const url = `https://sentry.io/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/`;
    let r: Response;
    try {
      r = await this.fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
    } catch {
      throw new ValidationError('could not reach Sentry to verify the project');
    }
    if (!r.ok) {
      throw new ValidationError(`the Sentry token cannot access ${org}/${project} (HTTP ${r.status})`);
    }
    const j = (await r.json().catch(() => null)) as { id?: unknown } | null;
    const id = j?.id != null ? String(j.id) : '';
    if (!/^\d+$/.test(id)) throw new ValidationError('unexpected response from Sentry while verifying the project');
    return id;
  }

  async deleteErrorTarget(slug: string) {
    const project = await this.detail(slug);
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.errorTarget.deleteMany({ where: { projectId: project.id } }),
    );
    await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.projectSecret.deleteMany({
        where: { projectId: project.id, name: ERROR_TRACKER_TOKEN_SECRET },
      }),
    );
  }

  /** Resolve {target, token} for runner-side ctx injection, or null if not configured. */
  async getErrorTargetForRunner(projectId: string): Promise<{
    adapterId: string;
    config: Record<string, unknown>;
    token: string;
  } | null> {
    const t = this.tenant.require();
    const target = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.errorTarget.findUnique({ where: { projectId } }),
    );
    if (!target) return null;
    const token = await this.getSecretPlaintext(projectId, ERROR_TRACKER_TOKEN_SECRET);
    if (!token) return null;
    return { adapterId: target.adapterId, config: target.config as any, token };
  }

  async getSchedule(slug: string) {
    const project = await this.detail(slug);
    const schedule = await this.prisma.withTenant(project.organizationId, (tx) =>
      tx.schedule.findUnique({ where: { projectId: project.id } }),
    );
    return schedule;
  }

  /**
   * Operator kill switch (#625) — project scope. Sets `runsPausedAt` so
   * worker-cron, RunService.runNow, and orchestrator.handleRunDue all
   * refuse to start new runs. In-flight runs continue; cancel them on
   * the run-detail page if needed. Idempotent (re-pausing updates the
   * timestamp + reason + actor).
   */
  async pauseRuns(slug: string, reason: string | null) {
    const t = this.tenant.require();
    const project = await this.detail(slug);
    const trimmedReason = reason?.trim() || null;
    if (trimmedReason && trimmedReason.length > PAUSE_REASON_MAX) {
      throw new ValidationError(`reason must be ≤ ${PAUSE_REASON_MAX} chars`);
    }
    const now = new Date();
    const updated = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.update({
        where: { id: project.id, organizationId: project.organizationId },
        data: {
          runsPausedAt: now,
          runsPauseReason: trimmedReason,
          runsPausedByUserId: t.userId,
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'project.runs.paused',
          target: { projectId: project.id, projectSlug: project.slug },
          metadata: { reason: trimmedReason },
        },
      }),
    );
    await this.eventlogSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: project.id,
      type: 'PROJECT_RUNS_PAUSED',
      actor: { kind: 'user', id: t.userId },
      payload: { reason: trimmedReason, pausedAt: now.toISOString() },
    });
    return {
      runsPausedAt: updated.runsPausedAt,
      runsPauseReason: updated.runsPauseReason,
      runsPausedByUserId: updated.runsPausedByUserId,
    };
  }

  async resumeRuns(slug: string) {
    const t = this.tenant.require();
    const project = await this.detail(slug);
    if (!project.runsPausedAt) {
      return { runsPausedAt: null, runsPauseReason: null, runsPausedByUserId: null };
    }
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.update({
        where: { id: project.id, organizationId: project.organizationId },
        data: {
          runsPausedAt: null,
          runsPauseReason: null,
          runsPausedByUserId: null,
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'project.runs.resumed',
          target: { projectId: project.id, projectSlug: project.slug },
          metadata: { previousReason: project.runsPauseReason ?? null },
        },
      }),
    );
    await this.eventlogSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: project.id,
      type: 'PROJECT_RUNS_RESUMED',
      actor: { kind: 'user', id: t.userId },
      payload: {},
    });
    return { runsPausedAt: null, runsPauseReason: null, runsPausedByUserId: null };
  }

  async updateSchedule(
    slug: string,
    input: { cron?: string; timezone?: string; enabled?: boolean; skipDates?: string[] },
  ) {
    const project = await this.detail(slug);
    if (input.cron !== undefined && !isPlausibleCron(input.cron)) {
      throw new ValidationError('cron must have 5 or 6 space-separated fields');
    }
    if (input.skipDates !== undefined) {
      if (!Array.isArray(input.skipDates)) {
        throw new ValidationError('skipDates must be an array of YYYY-MM-DD strings');
      }
      for (const d of input.skipDates) {
        if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) {
          throw new ValidationError(`skipDates entry not in YYYY-MM-DD format: ${String(d)}`);
        }
      }
    }
    const data: Record<string, unknown> = {};
    if (input.cron !== undefined) data.cron = input.cron;
    if (input.timezone !== undefined) data.timezone = input.timezone;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.skipDates !== undefined) data.skipDates = input.skipDates;
    return this.prisma.withTenant(project.organizationId, (tx) =>
      tx.schedule.upsert({
        where: { projectId: project.id },
        update: data,
        create: {
          organizationId: project.organizationId,
          projectId: project.id,
          cron: input.cron ?? '0 8 * * 1-5',
          timezone: input.timezone ?? 'UTC',
          enabled: input.enabled ?? true,
          skipDates: input.skipDates ?? [],
        },
      }),
    );
  }

  async getAutoPromoteRules(slug: string): Promise<AutoPromoteRuleType[]> {
    const project = await this.detail(slug);
    return ((project as any).autoPromoteRules ?? []) as AutoPromoteRuleType[];
  }

  async setAutoPromoteRules(slug: string, rules: unknown): Promise<AutoPromoteRuleType[]> {
    if (!Array.isArray(rules)) {
      throw new ValidationError('autoPromoteRules must be an array');
    }
    const parsed: AutoPromoteRuleType[] = [];
    for (let i = 0; i < rules.length; i++) {
      const r = AutoPromoteRule.safeParse(rules[i]);
      if (!r.success) {
        throw new ValidationError(`rule[${i}]: ${r.error.issues[0]?.message ?? 'invalid'}`);
      }
      parsed.push(r.data);
    }
    const seen = new Set<string>();
    for (const r of parsed) {
      if (seen.has(r.name)) throw new ValidationError(`duplicate rule name "${r.name}"`);
      seen.add(r.name);
    }
    const project = await this.detail(slug);
    const t = this.tenant.require();
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.update({
        where: { id: project.id, organizationId: project.organizationId },
        data: { autoPromoteRules: parsed as any },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'project.autoPromoteRules.updated',
          target: { projectId: project.id },
          metadata: { ruleCount: parsed.length, names: parsed.map((r) => r.name) },
        },
      }),
    );
    return parsed;
  }

  async testTracker(slug: string): Promise<{ ok: boolean; sample?: unknown; error?: string }> {
    const project = await this.detail(slug);
    try {
      const provider = await this.buildTrackerProvider(project.id);
      if (!provider) return { ok: false, error: 'Tracker not fully configured (missing target or token).' };
      const issues = await provider.listIssues({ max: 3 });
      return {
        ok: true,
        sample: issues.map((i) => ({ id: i.id, title: i.title, status: i.status, url: i.url })),
      };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }
}

/** Issue-backlog keys of a GitHub Issues tracker config. */
const ISSUE_SETTING_KEYS = [
  'approvalLabel',
  'proposedLabel',
  'inProgressLabel',
  'needsOwnerLabel',
  'autoQueueMaintainerIssues',
  'queueBacklogIssues',
  'maxIssuesPerRun',
  'priorityOrder',
] as const;

/** The issue-backlog settings of a stored tracker config, to keep across a repo reconnect. */
export function keptIssueSettings(config: unknown): Record<string, unknown> {
  const c = (config ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ISSUE_SETTING_KEYS) {
    const v = c[k];
    if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))
      out[k] = v;
  }
  return out;
}

type IssueBacklogSettingsInput = {
  proposedLabel?: string;
  inProgressLabel?: string;
  needsOwnerLabel?: string;
  autoQueueMaintainerIssues?: boolean;
  queueBacklogIssues?: boolean;
  maxIssuesPerRun?: number;
  priorityOrder?: string[];
};

/**
 * Validate the issue-backlog settings sent with a GitHub Issues tracker
 * (everything but the approval label, checked by the caller). Blank or
 * missing values fall back to the defaults and aren't stored.
 */
export function parseIssueBacklogSettings(
  config: Record<string, unknown> | undefined,
  approvalLabel: string | undefined,
): IssueBacklogSettingsInput {
  const out: IssueBacklogSettingsInput = {};
  const rawProposed = config?.proposedLabel;
  if (rawProposed !== undefined && rawProposed !== null && String(rawProposed).trim() !== '') {
    if (!isValidIssueLabel(rawProposed)) {
      throw new ValidationError('proposedLabel must be a GitHub label name (1–50 characters, no commas)');
    }
    out.proposedLabel = String(rawProposed).trim();
  }
  const proposed = (out.proposedLabel ?? DEFAULT_PROPOSED_LABEL).toLowerCase();
  const approval = (approvalLabel ?? DEFAULT_APPROVAL_LABEL).toLowerCase();
  if (proposed === approval) {
    throw new ValidationError('The proposed label must differ from the approval label.');
  }
  const rawInProgress = config?.inProgressLabel;
  if (rawInProgress !== undefined && rawInProgress !== null && String(rawInProgress).trim() !== '') {
    if (!isValidIssueLabel(rawInProgress)) {
      throw new ValidationError('inProgressLabel must be a GitHub label name (1–50 characters, no commas)');
    }
    out.inProgressLabel = String(rawInProgress).trim();
  }
  const inProgress = (out.inProgressLabel ?? DEFAULT_IN_PROGRESS_LABEL).toLowerCase();
  if (inProgress === approval || inProgress === proposed) {
    throw new ValidationError('The in-progress label must differ from the approval and proposed labels.');
  }
  // Put on an issue whose run stopped with PLAN_GAP (the approval label
  // comes off), so it waits for the owner.
  const rawNeedsOwner = config?.needsOwnerLabel;
  if (
    rawNeedsOwner !== undefined &&
    rawNeedsOwner !== null &&
    String(rawNeedsOwner).trim() !== ''
  ) {
    if (!isValidIssueLabel(rawNeedsOwner)) {
      throw new ValidationError(
        'needsOwnerLabel must be a GitHub label name (1–50 characters, no commas)',
      );
    }
    out.needsOwnerLabel = String(rawNeedsOwner).trim();
  }
  const needsOwner = (out.needsOwnerLabel ?? DEFAULT_NEEDS_OWNER_LABEL).toLowerCase();
  if (needsOwner === approval || needsOwner === proposed || needsOwner === inProgress) {
    throw new ValidationError(
      'The needs-owner label must differ from the approval, proposed and in-progress labels.',
    );
  }
  const auto = config?.autoQueueMaintainerIssues;
  if (auto !== undefined && auto !== null) {
    if (typeof auto !== 'boolean') throw new ValidationError('autoQueueMaintainerIssues must be true or false');
    if (auto) out.autoQueueMaintainerIssues = true;
  }
  // Backlog mode: issues a backlog-mode run files are labelled approved
  // and queued, so the agents feed their own queue. Off by default.
  const queueBacklog = config?.queueBacklogIssues;
  if (queueBacklog !== undefined && queueBacklog !== null) {
    if (typeof queueBacklog !== 'boolean')
      throw new ValidationError('queueBacklogIssues must be true or false');
    if (queueBacklog) out.queueBacklogIssues = true;
  }
  const max = config?.maxIssuesPerRun;
  if (max !== undefined && max !== null && max !== '') {
    const n = typeof max === 'string' ? Number(max) : max;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_ISSUES_PER_RUN_LIMIT) {
      throw new ValidationError(`maxIssuesPerRun must be a whole number from 0 to ${MAX_ISSUES_PER_RUN_LIMIT}`);
    }
    out.maxIssuesPerRun = n;
  }
  const order = config?.priorityOrder;
  if (order !== undefined && order !== null && order !== '') {
    const entries = Array.isArray(order)
      ? order
      : typeof order === 'string'
        ? order.split(/\r?\n/)
        : null;
    if (!entries || entries.some((e) => typeof e !== 'string')) {
      throw new ValidationError('priorityOrder must be a list of milestone titles or label names');
    }
    const named = entries.map((e) => (e as string).trim()).filter(Boolean);
    if (named.length > PRIORITY_ORDER_MAX) {
      throw new ValidationError(
        `priorityOrder can name at most ${PRIORITY_ORDER_MAX} milestones or labels`,
      );
    }
    if (named.some((e) => e.length > PRIORITY_ENTRY_MAX)) {
      throw new ValidationError(
        `Each priorityOrder entry must be at most ${PRIORITY_ENTRY_MAX} characters`,
      );
    }
    const normalized = priorityOrderOrDefault(named);
    if (normalized.length > 0) out.priorityOrder = normalized;
  }
  return out;
}
