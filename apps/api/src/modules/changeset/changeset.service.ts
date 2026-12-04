import { Injectable, Logger } from '@nestjs/common';
import { NotFoundError, GateRequiredError, ValidationError, matchPathRule, type DecisionKind } from '@mergecrew/domain';
import {
  getGitHubAppCredentials,
  type PullRequestDetail,
  type PullRequestFile,
  type PullRequestSnapshot,
} from '@mergecrew/adapters-vcs';
import { effectiveBaseBranch } from '@mergecrew/db';
import { PrismaService } from '../../common/prisma.service.js';
import { githubProviderForOrg } from '../../common/github-providers.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { QueueService } from '../../common/queue.service.js';
import { EventlogService } from '../../common/eventlog.service.js';
import {
  buildTimeline,
  coderReportOf,
  costByAgent,
  deriveDisplayStatus,
  deriveSummary,
  planOf,
  prBodyText,
  taskHeadline,
  usd,
  type ReviewVerdict,
  type StoryStep,
} from './changeset-story.js';

/** Live PR reads must never hold a page hostage. */
const GITHUB_TIMEOUT_MS = 5_000;
/** PR state, CI and size change slowly enough that a minute is fresh. */
const PR_CACHE_TTL_MS = 60_000;
const PR_CACHE_MAX = 5_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** The PR fields list rows and the detail header share. */
function prBrief(pr: PullRequestSnapshot) {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    createdAt: pr.createdAt,
    mergedAt: pr.mergedAt,
    closedAt: pr.closedAt,
    headBranch: pr.headBranch,
    ciState: pr.ci?.state ?? null,
  };
}

@Injectable()
export class ChangesetService {
  private readonly logger = new Logger(ChangesetService.name);
  private readonly prCache = new Map<string, { value: PullRequestSnapshot; expires: number }>();
  private readonly prDetailCache = new Map<string, { value: PullRequestDetail | null; expires: number }>();

  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private queue: QueueService,
    private elSvc: EventlogService,
  ) {}

  async list(projectSlug: string, opts: { status?: string; runId?: string; limit?: number }) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({ where: { slug: projectSlug, organizationId: t.organizationId } }),
    );
    if (!project) throw new NotFoundError();
    const take =
      opts.limit != null && Number.isFinite(opts.limit)
        ? Math.max(1, Math.min(Math.trunc(opts.limit), 200))
        : undefined;
    const rows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.findMany({
        where: {
          projectId: project.id,
          ...(opts.status ? { status: opts.status as any } : {}),
          ...(opts.runId ? { dailyRunId: opts.runId } : {}),
        },
        orderBy: { updatedAt: 'desc' },
        ...(take ? { take } : {}),
      }),
    );
    return this.withListSummaries(t.organizationId, project.id, rows);
  }

  /**
   * Adds what a list row needs to explain itself: a summary line, the
   * task's headline, run cost, diff size, live PR state and CI, and a
   * single display status. Everything past the stored row is best-effort:
   * a missing piece leaves its field null, and GitHub being slow or
   * unreachable falls back to the stored status.
   */
  private async withListSummaries<
    R extends {
      id: string;
      dailyRunId: string;
      workflowRunId: string | null;
      status: string;
      prNumber: number | null;
      isDryRun: boolean;
      droppedAt: Date | null;
      estimatedUsd: unknown;
      riskScoreBreakdown: unknown;
    },
  >(organizationId: string, projectId: string, rows: R[]) {
    if (rows.length === 0) return [];
    const dailyRunIds = [...new Set(rows.map((r) => r.dailyRunId))];
    const ids = rows.map((r) => r.id);
    const [steps, coderSteps, intents, reviews, prs] = await Promise.all([
      this.prisma.withTenant(organizationId, (tx) =>
        tx.agentStep.findMany({
          where: { organizationId, workflowRun: { dailyRunId: { in: dailyRunIds } } },
          select: { workflowRunId: true, totalUsdEstimate: true, workflowRun: { select: { dailyRunId: true } } },
        }),
      ),
      // First finished Coder step per workflow run: its report opens with
      // what the change did.
      this.prisma.withTenant(organizationId, (tx) =>
        tx.agentStep.findMany({
          where: {
            organizationId,
            workflowRun: { dailyRunId: { in: dailyRunIds } },
            status: 'done',
            OR: [{ graphNodeKey: { contains: 'coder' } }, { agentKind: { contains: 'Coder' } }],
          },
          orderBy: { startedAt: 'asc' },
          distinct: ['workflowRunId'],
          select: { workflowRunId: true, output: true, workflowRun: { select: { dailyRunId: true } } },
        }),
      ),
      this.prisma.withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findMany({
          where: { organizationId, pickedUpRunId: { in: dailyRunIds } },
          orderBy: { createdAt: 'asc' },
          select: { pickedUpRunId: true, body: true },
        }),
      ),
      this.prisma.withTenant(organizationId, (tx) =>
        tx.timelineEvent.findMany({
          where: { organizationId, changesetId: { in: ids }, type: 'CHANGESET_REVIEW_POSTED' },
          orderBy: { occurredAt: 'desc' },
          select: { changesetId: true, payload: true },
        }),
      ),
      this.prSnapshots(
        organizationId,
        projectId,
        rows.map((r) => r.prNumber).filter((n): n is number => typeof n === 'number'),
      ),
    ]);

    const costByWorkflow = new Map<string, number>();
    const costByDaily = new Map<string, number>();
    for (const s of steps) {
      const v = usd(s.totalUsdEstimate);
      costByWorkflow.set(s.workflowRunId, (costByWorkflow.get(s.workflowRunId) ?? 0) + v);
      const d = s.workflowRun.dailyRunId;
      costByDaily.set(d, (costByDaily.get(d) ?? 0) + v);
    }
    const intentByRun = new Map<string, string>();
    for (const i of intents) {
      if (i.pickedUpRunId && !intentByRun.has(i.pickedUpRunId)) intentByRun.set(i.pickedUpRunId, i.body);
    }
    const verdictByCs = new Map<string, ReviewVerdict>();
    for (const e of reviews) {
      const v = (e.payload as { verdict?: unknown } | null)?.verdict;
      if (e.changesetId && !verdictByCs.has(e.changesetId) && (v === 'approve' || v === 'request_changes')) {
        verdictByCs.set(e.changesetId, v);
      }
    }

    return rows.map((r) => {
      const coder =
        coderSteps.find((s) => r.workflowRunId && s.workflowRunId === r.workflowRunId) ??
        coderSteps.find((s) => s.workflowRun.dailyRunId === r.dailyRunId);
      const task = intentByRun.get(r.dailyRunId) ?? null;
      const pr = r.prNumber != null ? (prs.get(r.prNumber) ?? null) : null;
      const runCost = r.workflowRunId ? costByWorkflow.get(r.workflowRunId) : costByDaily.get(r.dailyRunId);
      const breakdown = (r.riskScoreBreakdown ?? null) as { filesChanged?: unknown; linesChanged?: unknown } | null;
      const reviewVerdict = verdictByCs.get(r.id) ?? null;
      return {
        ...r,
        summary: deriveSummary({ coderReport: coderReportOf(coder), task }),
        taskHeadline: taskHeadline(task),
        costUsd: runCost && runCost > 0 ? runCost : usd(r.estimatedUsd),
        filesChanged: pr ? pr.changedFiles : numOrNull(breakdown?.filesChanged),
        additions: pr ? pr.additions : null,
        deletions: pr ? pr.deletions : null,
        linesChanged: pr ? pr.additions + pr.deletions : numOrNull(breakdown?.linesChanged),
        reviewVerdict,
        pr: pr ? prBrief(pr) : null,
        displayStatus: deriveDisplayStatus({
          status: r.status,
          isDryRun: r.isDryRun,
          droppedAt: r.droppedAt,
          prNumber: r.prNumber,
          pr,
          ci: pr?.ci?.state ?? null,
          reviewVerdict,
        }),
      };
    });
  }

  /**
   * Live PR snapshots for a project's PRs, keyed by number. Best-effort:
   * returns an empty map when the project has no GitHub repo, the App
   * isn't configured, or GitHub doesn't answer in time.
   */
  private async prSnapshots(
    organizationId: string,
    projectId: string,
    numbers: number[],
  ): Promise<Map<number, PullRequestSnapshot>> {
    const out = new Map<number, PullRequestSnapshot>();
    if (numbers.length === 0) return out;
    const now = Date.now();
    const missing: number[] = [];
    for (const n of numbers) {
      const hit = this.prCache.get(`${organizationId}:${projectId}:${n}`);
      if (hit && hit.expires > now) out.set(n, hit.value);
      else missing.push(n);
    }
    if (missing.length === 0) return out;
    try {
      const gh = await this.githubFor(organizationId, projectId);
      if (!gh) return out;
      const fresh = await withTimeout(gh.provider.getPullRequestSnapshots(gh.repoRef, missing), GITHUB_TIMEOUT_MS);
      this.trimCache();
      for (const [n, snap] of fresh) {
        out.set(n, snap);
        this.prCache.set(`${organizationId}:${projectId}:${n}`, { value: snap, expires: now + PR_CACHE_TTL_MS });
      }
    } catch (err) {
      this.logger.warn(`PR snapshot fetch failed: ${(err as Error)?.message ?? err}`);
    }
    return out;
  }

  private async prDetail(
    organizationId: string,
    projectId: string,
    prNumber: number,
  ): Promise<{ pr: PullRequestDetail | null; unavailable: boolean }> {
    const key = `${organizationId}:${projectId}:${prNumber}:detail`;
    const hit = this.prDetailCache.get(key);
    if (hit && hit.expires > Date.now()) return { pr: hit.value, unavailable: false };
    try {
      const gh = await this.githubFor(organizationId, projectId);
      if (!gh) return { pr: null, unavailable: true };
      const pr = await withTimeout(gh.provider.getPullRequestDetail(gh.repoRef, prNumber), GITHUB_TIMEOUT_MS);
      this.trimCache();
      this.prDetailCache.set(key, { value: pr, expires: Date.now() + PR_CACHE_TTL_MS });
      return { pr, unavailable: false };
    } catch (err) {
      this.logger.warn(`PR detail fetch failed: ${(err as Error)?.message ?? err}`);
      return { pr: null, unavailable: true };
    }
  }

  private async githubFor(organizationId: string, projectId: string) {
    const creds = getGitHubAppCredentials();
    if (!creds) return null;
    const repo = await this.prisma.withTenant(organizationId, (tx) =>
      tx.connectedRepo.findUnique({ where: { projectId } }),
    );
    if (!repo || repo.disabledAt || (repo.vcsProvider && repo.vcsProvider !== 'github')) return null;
    return {
      provider: githubProviderForOrg(this.prisma, organizationId, creds),
      repoRef: {
        installationId: repo.installationId,
        repoId: repo.repoId ?? undefined,
        repoFullName: repo.repoFullName,
        defaultBranch: effectiveBaseBranch(repo),
      },
    };
  }

  private trimCache() {
    if (this.prCache.size > PR_CACHE_MAX) this.prCache.clear();
    if (this.prDetailCache.size > PR_CACHE_MAX) this.prDetailCache.clear();
  }

  /**
   * Resolve a changeset scoped explicitly to the tenant org and — when the
   * route carries one — the URL's `:projectSlug`. Binding the object to the
   * URL project is what lets the global DemoProjectGuard (which inspects
   * the URL project) also cover the object being mutated.
   */
  private async findScoped(csId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const cs = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.findFirst({
        where: {
          id: csId,
          organizationId: t.organizationId,
          ...(projectSlug !== undefined
            ? { project: { slug: projectSlug, organizationId: t.organizationId, deletedAt: null } }
            : {}),
        },
      }),
    );
    if (!cs) throw new NotFoundError();
    return cs;
  }

  async get(csId: string, projectSlug?: string) {
    const t = this.tenant.require();
    const r = await this.findScoped(csId, projectSlug);
    // Agent-review state (#421, V2.al). Computed from the latest
    // CHANGESET_REVIEW_POSTED event the runner emitted for this
    // changeset (#420). Folded into the detail response so the
    // changeset page renders a chip without a second request.
    // Three states the page cares about:
    //   pending          — PR open as draft, reviewer hasn't run yet
    //   request_changes  — reviewer requested changes (still draft)
    //   approve          — reviewer approved (PR flipped to ready-for-review)
    // Absent for changesets without a PR or runs that don't use a Reviewer agent.
    const latestReview = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.timelineEvent.findFirst({
        where: { changesetId: csId, organizationId: t.organizationId, type: 'CHANGESET_REVIEW_POSTED' },
        orderBy: { occurredAt: 'desc' },
        select: { payload: true, occurredAt: true },
      }),
    );
    const reviewPayload = latestReview?.payload as
      | { verdict?: 'approve' | 'request_changes'; flippedToReady?: boolean }
      | null
      | undefined;
    const agentReview = reviewPayload?.verdict
      ? {
          verdict: reviewPayload.verdict,
          flippedToReady: !!reviewPayload.flippedToReady,
          at: latestReview?.occurredAt ?? null,
        }
      : null;
    const story = await this.story(t.organizationId, r, agentReview?.verdict ?? null);
    return { ...r, agentReview, ...story };
  }

  /**
   * The detail page's story of a change: what was asked (the task the
   * run picked up), what changed (summary, plan, Coder report, files),
   * how it went (a timeline from plan to merge with per-agent cost) and
   * the run it came from. Stored data first; the live PR (body, commits,
   * files, CI, merge) is added when GitHub answers.
   */
  private async story(
    organizationId: string,
    cs: {
      id: string;
      projectId: string;
      dailyRunId: string;
      workflowRunId: string | null;
      status: string;
      title: string;
      whyParagraph: string | null;
      prNumber: number | null;
      isDryRun: boolean;
      droppedAt: Date | null;
      estimatedUsd: unknown;
      riskScoreBreakdown: unknown;
    },
    reviewVerdict: ReviewVerdict | null,
  ) {
    const [run, steps, intent, events, live] = await Promise.all([
      this.prisma.withTenant(organizationId, (tx) =>
        tx.dailyRun.findFirst({
          where: { id: cs.dailyRunId, organizationId },
          select: { id: true, status: true, startedAt: true, finishedAt: true, scheduledAt: true },
        }),
      ),
      this.prisma.withTenant(organizationId, (tx) =>
        tx.agentStep.findMany({
          where: cs.workflowRunId
            ? { organizationId, workflowRunId: cs.workflowRunId }
            : { organizationId, workflowRun: { dailyRunId: cs.dailyRunId } },
          orderBy: { startedAt: 'asc' },
          select: {
            id: true,
            agentKind: true,
            graphNodeKey: true,
            status: true,
            attempt: true,
            startedAt: true,
            finishedAt: true,
            totalUsdEstimate: true,
            output: true,
            failureReason: true,
          },
        }),
      ),
      this.prisma.withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findFirst({
          where: { organizationId, pickedUpRunId: cs.dailyRunId },
          orderBy: { createdAt: 'asc' },
          select: { body: true },
        }),
      ),
      this.prisma.withTenant(organizationId, (tx) =>
        tx.timelineEvent.findMany({
          where: {
            organizationId,
            OR: [{ changesetId: cs.id }, { dailyRunId: cs.dailyRunId, type: 'REVIEW_LOOP_EXHAUSTED' }],
          },
          orderBy: { occurredAt: 'asc' },
          select: { type: true, occurredAt: true, payload: true },
          take: 200,
        }),
      ),
      cs.prNumber != null
        ? this.prDetail(organizationId, cs.projectId, cs.prNumber)
        : Promise.resolve({ pr: null, unavailable: false }),
    ]);

    const pr = live.pr;
    const isKind = (s: StoryStep, k: string) => (s.graphNodeKey || s.agentKind || '').toLowerCase().includes(k);
    const plan = planOf(steps.find((s) => s.status === 'done' && isKind(s, 'planner')));
    const coderReport = coderReportOf(steps.find((s) => s.status === 'done' && isKind(s, 'coder')));
    const task = intent?.body ?? null;
    const prBody = prBodyText(pr?.body, pr?.title ?? cs.title);
    const stepCost = steps.reduce((sum, s) => sum + usd(s.totalUsdEstimate), 0);
    const breakdown = (cs.riskScoreBreakdown ?? null) as { filesChanged?: unknown; linesChanged?: unknown } | null;

    return {
      summary: deriveSummary({ coderReport, prBody, plan, task: task ?? cs.whyParagraph }),
      task,
      taskHeadline: taskHeadline(task),
      plan,
      coderReport,
      prBody,
      costUsd: stepCost > 0 ? stepCost : usd(cs.estimatedUsd),
      costByAgent: costByAgent(steps),
      filesChanged: pr ? pr.changedFiles : numOrNull(breakdown?.filesChanged),
      additions: pr ? pr.additions : null,
      deletions: pr ? pr.deletions : null,
      linesChanged: pr ? pr.additions + pr.deletions : numOrNull(breakdown?.linesChanged),
      files: pr?.files ?? [],
      commits: pr?.commits ?? [],
      pr: pr ? { ...prBrief(pr), baseBranch: pr.baseBranch, ci: pr.ci } : null,
      prUnavailable: cs.prNumber != null && live.unavailable,
      reviewVerdict,
      displayStatus: deriveDisplayStatus({
        status: cs.status,
        isDryRun: cs.isDryRun,
        droppedAt: cs.droppedAt,
        prNumber: cs.prNumber,
        pr,
        ci: pr?.ci?.state ?? null,
        reviewVerdict,
      }),
      timeline: buildTimeline({ steps, events, pr }),
      runs: run
        ? [
            {
              id: run.id,
              workflowRunId: cs.workflowRunId,
              status: run.status,
              startedAt: run.startedAt ?? run.scheduledAt,
              finishedAt: run.finishedAt,
            },
          ]
        : [],
    };
  }

  async digestFor(projectSlug: string, dateISO: string) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({ where: { slug: projectSlug, organizationId: t.organizationId } }),
    );
    if (!project) throw new NotFoundError();
    const start = new Date(dateISO);
    const end = new Date(start.getTime() + 24 * 3600_000);
    const items = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.findMany({
        where: {
          projectId: project.id,
          updatedAt: { gte: start, lt: end },
        },
        orderBy: { updatedAt: 'desc' },
      }),
    );
    return {
      date: dateISO.slice(0, 10),
      items,
      totalCost: items.reduce((s, c) => s + Number(c.estimatedUsd), 0),
    };
  }

  async decide(csId: string, kind: DecisionKind, comment?: string, projectSlug?: string) {
    const t = this.tenant.require();
    const cs = await this.findScoped(csId, projectSlug);

    // Hard product invariant: production promote requires operator+.
    if (kind === 'promote' && t.role !== 'owner' && t.role !== 'admin' && t.role !== 'operator') {
      throw new GateRequiredError('production_promote', 'operator');
    }

    const decision = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.decision.create({
        data: {
          organizationId: t.organizationId,
          changesetId: csId,
          userId: t.userId,
          kind,
          comment: comment ?? null,
        },
      }),
    );

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.update({
        where: { id: csId, organizationId: t.organizationId },
        data: {
          status: kind === 'promote' ? 'promoted' : kind === 'rollback' ? 'rolled_back' : 'deferred',
          updatedAt: new Date(),
        },
      }),
    );

    if (kind === 'promote') {
      await this.queue.get('orchestrator.dispatch').add(
        'promote',
        { changesetId: csId, organizationId: t.organizationId, userId: t.userId },
        { removeOnComplete: 1000 },
      );
    } else if (kind === 'rollback') {
      await this.queue.get('orchestrator.dispatch').add(
        'rollback',
        { changesetId: csId, organizationId: t.organizationId, userId: t.userId },
        { removeOnComplete: 1000 },
      );
    }

    await this.elSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: cs.projectId,
      dailyRunId: cs.dailyRunId,
      changesetId: csId,
      type:
        kind === 'promote'
          ? 'CHANGESET_PROMOTED'
          : kind === 'rollback'
            ? 'CHANGESET_ROLLED_BACK'
            : 'AGENT_DECISION',
      actor: { kind: 'user', id: t.userId },
      payload: { kind, comment: comment ?? null, decisionId: decision.id },
    });

    return decision;
  }

  async getDiff(
    csId: string,
    projectSlug?: string,
  ): Promise<{ prNumber: number; files: PullRequestFile[] }> {
    const t = this.tenant.require();
    const cs = await this.findScoped(csId, projectSlug);
    if (!cs.prNumber) {
      throw new ValidationError('changeset has no open PR — diff is not available yet');
    }
    const repo = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.connectedRepo.findUnique({ where: { projectId: cs.projectId } }),
    );
    if (!repo) {
      throw new ValidationError('project has no connected repo — cannot fetch diff');
    }
    const creds = getGitHubAppCredentials();
    if (!creds) {
      throw new ValidationError('GitHub App not configured on this server');
    }
    const provider = githubProviderForOrg(this.prisma, t.organizationId, creds);
    const files = await provider.getPullRequestFiles(
      {
        installationId: repo.installationId,
        repoFullName: repo.repoFullName,
        defaultBranch: effectiveBaseBranch(repo),
      },
      cs.prNumber,
    );
    return { prNumber: cs.prNumber, files };
  }

  /**
   * One-click rollback (#287). Opens a `git revert` PR via the VCS
   * adapter for an already-merged changeset, then marks the row
   * rolled_back and writes an audit entry. The detail page reads the
   * stamped `revertPrNumber + revertPrUrl` to render a link.
   *
   * Migrations caveat: if any path in the original PR is a database
   * migration (the `migrations` path rules in @mergecrew/domain) we
   * surface the warning in the response so the UI
   * shows the operator before they click confirm — but we don't refuse
   * the action, only document the consequence.
   */
  async rollback(csId: string, projectSlug?: string): Promise<{
    ok: true;
    revertPrNumber: number;
    revertPrUrl: string;
    migrationsWarning: boolean;
    migrationFiles: string[];
  }> {
    const t = this.tenant.require();
    const cs = await this.findScoped(csId, projectSlug);
    if (cs.status !== 'promoted') {
      throw new ValidationError(
        `rollback requires status=promoted, got ${cs.status}. Only merged changesets can be rolled back.`,
      );
    }
    if (!cs.prNumber) {
      throw new ValidationError('changeset has no PR number — nothing to revert');
    }
    if (cs.revertPrNumber) {
      throw new ValidationError(
        `changeset already rolled back via PR #${cs.revertPrNumber}`,
      );
    }
    const repo = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.connectedRepo.findUnique({ where: { projectId: cs.projectId } }),
    );
    if (!repo) {
      throw new ValidationError('project has no connected repo — cannot open revert PR');
    }
    const creds = getGitHubAppCredentials();
    if (!creds) {
      throw new ValidationError('GitHub App not configured on this server');
    }
    const provider = githubProviderForOrg(this.prisma, t.organizationId, creds);
    const repoRef = {
      installationId: repo.installationId,
      repoId: repo.repoId ?? undefined,
      repoFullName: repo.repoFullName,
      defaultBranch: effectiveBaseBranch(repo),
    };

    // Pre-flight: enumerate files in the original PR so the response
    // can flag the migrations caveat. Best-effort — a fetch failure
    // doesn't block the revert; the caveat just goes unmentioned.
    let migrationFiles: string[] = [];
    try {
      const files = await provider.getPullRequestFiles(repoRef, cs.prNumber);
      migrationFiles = files
        .map((f) => f.path)
        .filter((p) => matchPathRule(p, { categories: ['migrations'] }) !== undefined);
    } catch {
      /* swallow — caveat detection is non-essential */
    }

    const { revertPrNumber } = await provider.revertPullRequest(repoRef, cs.prNumber);
    // GitHub-style revert PR URL — the provider only returns the number,
    // not the URL, but the URL is mechanical from the repo + number.
    const revertPrUrl = `https://github.com/${repo.repoFullName}/pull/${revertPrNumber}`;

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.update({
        where: { id: csId, organizationId: t.organizationId },
        data: {
          status: 'rolled_back',
          revertPrNumber,
          revertPrUrl,
          updatedAt: new Date(),
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'changeset.rollback_initiated',
          target: { changesetId: csId, projectId: cs.projectId },
          metadata: {
            originalPrNumber: cs.prNumber,
            revertPrNumber,
            revertPrUrl,
            migrationsTouched: migrationFiles,
          },
        },
      }),
    );
    await this.elSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: cs.projectId,
      dailyRunId: cs.dailyRunId,
      changesetId: csId,
      type: 'CHANGESET_ROLLED_BACK',
      actor: { kind: 'user', id: t.userId },
      payload: { revertPrNumber, revertPrUrl, source: 'one_click' },
    });

    return {
      ok: true,
      revertPrNumber,
      revertPrUrl,
      migrationsWarning: migrationFiles.length > 0,
      migrationFiles,
    };
  }

  /**
   * Drop a not-yet-promoted changeset from the digest (#471). The
   * conceptual sibling of rollback: rollback unwinds something
   * shipped to prod; drop hides something that landed on dev so the
   * promote digest never offers it again. Mechanically both open a
   * revert PR via the VCS adapter — drop targets the base PR branch
   * (the dev branch the changeset's original PR merged into).
   *
   * Idempotent: a second click returns the existing revert PR URL
   * rather than opening a duplicate. Callers should rely on this so
   * UI double-tap doesn't fan out into two PRs.
   */
  async drop(csId: string, projectSlug?: string): Promise<{
    ok: true;
    revertPrUrl: string;
    droppedAt: string;
    alreadyDropped: boolean;
  }> {
    const t = this.tenant.require();
    const cs = await this.findScoped(csId, projectSlug);
    if (!cs.prNumber) {
      throw new ValidationError(
        'changeset_not_merged: drop requires a merged PR to revert against',
      );
    }
    if (cs.lastPromoteRunId) {
      throw new ValidationError(
        'already_promoted: changesets already shipped to prod should be rolled back, not dropped',
      );
    }
    if (cs.droppedAt && cs.dropRevertPrUrl) {
      return {
        ok: true,
        revertPrUrl: cs.dropRevertPrUrl,
        droppedAt: cs.droppedAt.toISOString(),
        alreadyDropped: true,
      };
    }

    const repo = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.connectedRepo.findUnique({ where: { projectId: cs.projectId } }),
    );
    if (!repo) {
      throw new ValidationError('no_connected_repo: cannot open a revert PR');
    }
    if (!process.env.GITHUB_APP_ID || !process.env.GITHUB_APP_PRIVATE_KEY) {
      throw new ValidationError('github_app_not_configured');
    }
    const provider = githubProviderForOrg(this.prisma, t.organizationId, {
      appId: process.env.GITHUB_APP_ID,
      privateKey: process.env.GITHUB_APP_PRIVATE_KEY,
    });
    const repoRef = {
      installationId: repo.installationId,
      repoId: repo.repoId ?? undefined,
      repoFullName: repo.repoFullName,
      defaultBranch: effectiveBaseBranch(repo),
    };

    const { revertPrNumber } = await provider.revertPullRequest(repoRef, cs.prNumber);
    const revertPrUrl = `https://github.com/${repo.repoFullName}/pull/${revertPrNumber}`;
    const droppedAt = new Date();

    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.update({
        where: { id: csId, organizationId: t.organizationId },
        data: {
          droppedAt,
          dropRevertPrUrl: revertPrUrl,
          updatedAt: droppedAt,
        },
      }),
    );
    await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.auditLogEntry.create({
        data: {
          organizationId: t.organizationId,
          actorUserId: t.userId,
          action: 'changeset.dropped',
          target: { changesetId: csId, projectId: cs.projectId },
          metadata: { originalPrNumber: cs.prNumber, revertPrNumber, revertPrUrl },
        },
      }),
    );
    await this.elSvc.eventlog.emit({
      organizationId: t.organizationId,
      projectId: cs.projectId,
      dailyRunId: cs.dailyRunId,
      changesetId: csId,
      type: 'CHANGESET_DROPPED',
      actor: { kind: 'user', id: t.userId },
      payload: { revertPrNumber, revertPrUrl },
    });

    return {
      ok: true,
      revertPrUrl,
      droppedAt: droppedAt.toISOString(),
      alreadyDropped: false,
    };
  }

  /**
   * Recent rollbacks for a project (#289). Surfaces the last N
   * one-click rollback events on the project Guardrails settings
   * card so operators have a passive audit trail without needing to
   * open the full audit log.
   */
  async recentRollbacks(projectSlug: string, limit = 3) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({ where: { slug: projectSlug, organizationId: t.organizationId } }),
    );
    if (!project) throw new NotFoundError();
    const rows = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.changeset.findMany({
        where: {
          projectId: project.id,
          status: 'rolled_back',
          revertPrNumber: { not: null },
        },
        select: {
          id: true,
          title: true,
          revertPrNumber: true,
          revertPrUrl: true,
          updatedAt: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: Math.max(1, Math.min(limit, 25)),
      }),
    );
    return rows;
  }

  async groupPromote(projectSlug: string, dateISO: string, ids: string[]) {
    const t = this.tenant.require();
    const project = await this.prisma.withTenant(t.organizationId, (tx) =>
      tx.project.findFirst({ where: { slug: projectSlug, organizationId: t.organizationId } }),
    );
    if (!project) throw new NotFoundError();
    const decisions: any[] = [];
    for (const id of ids) {
      decisions.push(await this.decide(id, 'promote', undefined, projectSlug));
    }
    await this.queue.get('orchestrator.dispatch').add(
      'group_promote',
      { projectId: project.id, organizationId: t.organizationId, ids },
      { removeOnComplete: 1000 },
    );
    return { decisions, dateISO };
  }
}
