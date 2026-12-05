import type { Logger } from 'pino';
import { withSystem, withTenant } from '@mergecrew/db';
import type { RawGitHubIssue } from '@mergecrew/adapters-tracker';
import {
  HELD_LABEL_STATES,
  INTENT_STATUS_CANCELLED,
  INTENT_STATUS_PICKED_UP,
  INTENT_STATUS_QUEUED,
  issueDependencies,
  issueQueueRank,
  issueQueueVerdict,
  issueSourceKey,
  issueTaskBody,
  isQueuedBacklogFiling,
  parseIssueSourceKey,
  planIssueTask,
  type ExistingIssueTask,
  type GitHubActor,
  type GitHubTrustGate,
  type IssueTaskAction,
  type IssueTrigger,
} from '@mergecrew/domain';
import { TERMINAL_STATUSES } from './run-outcome.js';
import {
  issuesClientFor,
  loadIssueSyncTarget,
  type IssueSyncTarget,
} from './github-issue-client.js';

/**
 * GitHub issues → queued tasks (see `@mergecrew/domain` github-issue-intake
 * for the rules). Two entry points, both idempotent and free of LLM calls:
 *
 *   - `handleIssuesWebhook`: an `issues` webhook names an issue that
 *     changed; the issue is re-read from GitHub (webhooks can arrive out
 *     of order) and its task rows brought in line.
 *   - `reconcileProjectIssues`: worker-cron's periodic pass; one list
 *     call per project for issues updated since the last pass, to catch
 *     missed webhooks.
 *
 * Queuing never starts a run, so a paused org / project still queues.
 */

export const ISSUES_QUEUE = 'github.issues';

/** Issue actions that can change whether (or how) an issue is queued. */
const SYNC_ACTIONS = new Set([
  'opened',
  'edited',
  'closed',
  'reopened',
  'labeled',
  'unlabeled',
  'deleted',
  'transferred',
  // Assigning an issue claims it; unassigning releases it.
  'assigned',
  'unassigned',
  // The milestone can set the task's place in the run order.
  'milestoned',
  'demilestoned',
]);

// ─── Task store ─────────────────────────────────────────────────────────

export interface NewIssueTask {
  organizationId: string;
  projectId: string;
  sourceKey: string;
  body: string;
  issueUrl: string | null;
  issueNumber: number;
  /** Run-order rank (`issueQueueRank`); null runs after ranked tasks. */
  queueRank?: number | null;
}

/** The task-row operations the sync needs; Prisma in production, in-memory in tests. */
export interface IssueTaskStore {
  /** Every task row for this issue, with whether a picking run is still going. */
  listForIssue(projectId: string, sourceKey: string): Promise<ExistingIssueTask[]>;
  /** Insert a queued task. `false` when one is already queued (unique index). */
  create(task: NewIssueTask): Promise<boolean>;
  /** Refresh a task's body and run-order rank, only while it is still queued. */
  updateBody(
    id: string,
    body: string,
    issueUrl: string | null,
    queueRank?: number | null,
  ): Promise<void>;
  /** Cancel tasks that are still queued. */
  cancel(ids: string[], reason: string): Promise<void>;
  /**
   * Whether a backlog-mode run of this project filed issue `number` of
   * `repoFullName` with the approval label (`queueBacklogIssues`), from
   * the project's recorded `tracker.create_issue` calls. Omitted: never.
   */
  filedByBacklogRun?(args: {
    projectId: string;
    repoFullName: string;
    number: number;
    approvalLabel: string;
  }): Promise<boolean>;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    (err as { code?: string } | null)?.code === 'P2002' ||
    /unique constraint/i.test(String((err as Error)?.message))
  );
}

export function prismaIssueTaskStore(organizationId: string): IssueTaskStore {
  return {
    async listForIssue(projectId, sourceKey) {
      const rows = await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.findMany({
          where: { projectId, sourceKey },
          select: {
            id: true,
            status: true,
            body: true,
            cancelReason: true,
            createdAt: true,
            issueLabelState: true,
            queueRank: true,
            pickedUpRun: { select: { status: true } },
          },
        }),
      );
      return rows.map((r) => ({
        id: r.id,
        status: r.status,
        body: r.body,
        cancelReason: r.cancelReason,
        createdAt: r.createdAt,
        runActive: r.pickedUpRun ? !TERMINAL_STATUSES.includes(r.pickedUpRun.status) : false,
        issueLabelState: r.issueLabelState,
        queueRank: r.queueRank,
      }));
    },
    async create(task) {
      try {
        await withTenant(organizationId, (tx) =>
          tx.intentInboxItem.create({
            data: {
              organizationId: task.organizationId,
              projectId: task.projectId,
              submittedByUserId: null,
              body: task.body,
              sourceKey: task.sourceKey,
              issueUrl: task.issueUrl,
              issueNumber: task.issueNumber,
              queueRank: task.queueRank ?? null,
            },
          }),
        );
        return true;
      } catch (err) {
        if (isUniqueViolation(err)) return false;
        throw err;
      }
    },
    async updateBody(id, body, issueUrl, queueRank) {
      await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.updateMany({
          where: { id, status: INTENT_STATUS_QUEUED },
          data: {
            body,
            ...(issueUrl ? { issueUrl } : {}),
            ...(queueRank !== undefined ? { queueRank } : {}),
          },
        }),
      );
    },
    async cancel(ids, reason) {
      await withTenant(organizationId, (tx) =>
        tx.intentInboxItem.updateMany({
          where: { id: { in: ids }, status: INTENT_STATUS_QUEUED },
          data: { status: INTENT_STATUS_CANCELLED, cancelReason: reason },
        }),
      );
    },
    async filedByBacklogRun(args) {
      const rows = await withTenant(organizationId, (tx) =>
        tx.toolCall.findMany({
          where: {
            skillName: 'tracker.create_issue',
            isError: false,
            output: { path: ['output', 'id'], equals: String(args.number) },
            step: { workflowRun: { dailyRun: { projectId: args.projectId } } },
          },
          select: { output: true },
          take: 5,
        }),
      );
      return rows.some((r) => isQueuedBacklogFiling(r.output, args));
    },
  };
}

// ─── One issue ──────────────────────────────────────────────────────────

/**
 * Bring one issue's task rows in line with the issue as it is now.
 * Returns the action taken (`none` when nothing changed).
 */
export async function syncIssue(args: {
  target: Pick<
    IssueSyncTarget,
    'organizationId' | 'projectId' | 'repoFullName' | 'settings' | 'budgetProfiles'
  >;
  issue: RawGitHubIssue;
  gate: GitHubTrustGate;
  store: IssueTaskStore;
  trigger: IssueTrigger;
  /** Signed webhook sender who just added the approval label. */
  labeledBy?: GitHubActor | null;
  /**
   * Whether issue `n` of the repo is open, for the "Depends on" check.
   * Omitted: dependencies aren't checked.
   */
  isOpen?: (n: number) => Promise<boolean>;
}): Promise<IssueTaskAction> {
  const { target, issue, gate, store, trigger, isOpen } = args;
  const sourceKey = issueSourceKey(target.repoFullName, issue.number);
  const existing = await store.listForIssue(target.projectId, sourceKey);
  // The in-progress label this project's own run put on the issue isn't
  // someone else's claim (e.g. a plan-only run handed the task back).
  const heldHere = existing.some((t) => HELD_LABEL_STATES.has(t.issueLabelState ?? ''));
  const deps = issueDependencies(issue.body, target.repoFullName, issue.number);
  const openDependencies =
    isOpen && deps.length > 0
      ? async () => {
          const open: number[] = [];
          for (const n of deps) if (await isOpen(n)) open.push(n);
          return open;
        }
      : undefined;
  const filedByBacklogRun =
    target.settings.queueBacklogIssues && store.filedByBacklogRun
      ? () =>
          store.filedByBacklogRun!({
            projectId: target.projectId,
            repoFullName: target.repoFullName,
            number: issue.number,
            approvalLabel: target.settings.approvalLabel,
          })
      : undefined;
  const verdict = await issueQueueVerdict(gate, issue, target.settings, {
    labeledBy: args.labeledBy,
    heldHere,
    openDependencies,
    filedByBacklogRun,
  });
  const body = issueTaskBody(issue, { budgetProfiles: target.budgetProfiles ?? [] });
  const queueRank = issueQueueRank(issue, target.settings.priorityOrder ?? []);
  const action = planIssueTask({ verdict, existing, body, trigger, queueRank });
  switch (action.kind) {
    case 'create': {
      const created = await store.create({
        organizationId: target.organizationId,
        projectId: target.projectId,
        sourceKey,
        body,
        issueUrl: issue.html_url ?? null,
        issueNumber: issue.number,
        queueRank,
      });
      return created ? action : { kind: 'none', reason: 'up_to_date' };
    }
    case 'update_body':
      await store.updateBody(action.id, body, issue.html_url ?? null, queueRank);
      return action;
    case 'cancel':
      await store.cancel(action.ids, action.reason);
      return action;
    default:
      return action;
  }
}

// ─── Webhook ────────────────────────────────────────────────────────────

interface IssuesWebhookPayload {
  action?: string;
  issue?: RawGitHubIssue;
  label?: { name?: string | null } | null;
  sender?: GitHubActor | null;
  repository?: { id?: number | string; full_name?: string };
  installation?: { id?: number | string };
}

/** The issue-sync targets an `issues` webhook routes to: same installation and repo id. */
export async function routeIssuesWebhook(
  payload: IssuesWebhookPayload,
): Promise<IssueSyncTarget[]> {
  const installationId = payload.installation?.id != null ? String(payload.installation.id) : '';
  const repoId = payload.repository?.id != null ? String(payload.repository.id) : '';
  if (!/^\d+$/.test(installationId) || !/^\d+$/.test(repoId)) return [];
  const repos = await withSystem((tx) =>
    tx.connectedRepo.findMany({
      where: { vcsProvider: 'github', installationId, repoId, disabledAt: null },
      select: { organizationId: true, projectId: true },
    }),
  );
  const out: IssueSyncTarget[] = [];
  for (const r of repos) {
    const t = await loadIssueSyncTarget(r.organizationId, r.projectId);
    if (t) out.push(t);
  }
  return out;
}

export interface IssueSyncDeps {
  logger: Logger;
  /** Overridable in tests. */
  loadTargets?: (payload: IssuesWebhookPayload) => Promise<IssueSyncTarget[]>;
  clientFor?: (target: IssueSyncTarget) => Promise<IssueSyncClient | null>;
  storeFor?: (organizationId: string) => IssueTaskStore;
  /** Issue tasks finished with a pull request (`prismaMergeCandidates`). */
  mergeCandidatesFor?: (target: IssueSyncTarget) => Promise<MergeCandidate[]>;
}

/** The GitHub calls the sync makes. `GitHubIssuesProvider` implements it. */
export interface IssueSyncClient {
  readonly trust: GitHubTrustGate;
  getIssueRaw(number: number): Promise<RawGitHubIssue | null>;
  listIssuesUpdatedSince(since: Date, perPage?: number): Promise<RawGitHubIssue[]>;
  /** Every open issue; without it, waiting issues are only re-checked when they change. */
  listOpenIssuesRaw?(maxPages?: number): Promise<{ issues: RawGitHubIssue[]; complete: boolean }>;
  /** When pull request `n` was merged, or null (open, closed unmerged, gone). */
  pullRequestMergedAt?(n: number): Promise<string | null>;
  /** Close an open issue as completed, with a comment. */
  closeIssueAsCompleted?(n: number, comment: string): Promise<void>;
}

// ─── Issues of merged pull requests ─────────────────────────────────────

/** A task a run of this project picked up from an issue, and the pull request that run opened. */
export interface MergeCandidate {
  issueNumber: number;
  prNumber: number;
}

/** How far back picked-up issue tasks are checked for a merged pull request. */
export const MERGE_CHECK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Pull requests one pass checks at most (one GitHub call each). */
export const MERGE_CHECK_MAX = 10;

const PR_URL_RE = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i;

/**
 * Picked-up issue tasks of the last 30 days whose run opened a pull
 * request on the project's repo: the issue number and the PR number.
 */
export async function prismaMergeCandidates(
  target: IssueSyncTarget,
  now = new Date(),
): Promise<MergeCandidate[]> {
  const rows = await withTenant(target.organizationId, (tx) =>
    tx.intentInboxItem.findMany({
      where: {
        projectId: target.projectId,
        status: INTENT_STATUS_PICKED_UP,
        issueNumber: { not: null },
        sourceKey: { startsWith: 'github:issue:' },
        createdAt: { gte: new Date(now.getTime() - MERGE_CHECK_WINDOW_MS) },
        pickedUpRunId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        sourceKey: true,
        issueNumber: true,
        pickedUpRun: {
          select: { changesets: { where: { prUrl: { not: null } }, select: { prUrl: true } } },
        },
      },
    }),
  );
  const repo = target.repoFullName.trim().toLowerCase();
  const out: MergeCandidate[] = [];
  for (const r of rows) {
    const key = parseIssueSourceKey(r.sourceKey);
    if (!key || key.repoFullName.toLowerCase() !== repo || !r.issueNumber) continue;
    for (const c of r.pickedUpRun?.changesets ?? []) {
      const m = PR_URL_RE.exec(c.prUrl ?? '');
      if (m && m[1]!.toLowerCase() === repo)
        out.push({ issueNumber: r.issueNumber, prNumber: Number(m[2]) });
    }
  }
  return out;
}

/**
 * Close the open issues whose task a run of this project finished with a
 * pull request that has since merged. GitHub's own "Closes #n" doesn't
 * fire for every merge (not for one made by a GitHub Actions workflow's
 * token, for example), and an issue left open would hold back every
 * issue that depends on it. Only issues still open are checked, at most
 * `MERGE_CHECK_MAX` pull requests per pass.
 */
export async function closeIssuesOfMergedPrs(args: {
  target: IssueSyncTarget;
  client: IssueSyncClient;
  openNumbers: Set<number>;
  candidates: MergeCandidate[];
  logger?: Logger;
}): Promise<number[]> {
  const { client, openNumbers } = args;
  if (!client.pullRequestMergedAt || !client.closeIssueAsCompleted) return [];
  const byPr = new Map<number, number[]>();
  for (const c of args.candidates) {
    if (!openNumbers.has(c.issueNumber)) continue;
    const list = byPr.get(c.prNumber) ?? [];
    if (!list.includes(c.issueNumber)) list.push(c.issueNumber);
    byPr.set(c.prNumber, list);
  }
  const closed: number[] = [];
  let checked = 0;
  for (const [pr, issues] of byPr) {
    if (checked >= MERGE_CHECK_MAX) break;
    checked++;
    const mergedAt = await client.pullRequestMergedAt(pr);
    if (!mergedAt) continue;
    for (const n of issues) {
      if (closed.includes(n)) continue;
      await client.closeIssueAsCompleted(
        n,
        `Closed by #${pr}, which merged. mergecrew closes the issue a run worked on once its pull request merges.`,
      );
      closed.push(n);
      openNumbers.delete(n);
    }
  }
  if (closed.length > 0) {
    args.logger?.info(
      { projectId: args.target.projectId, closed },
      'issue sync: closed issues of merged pull requests',
    );
  }
  return closed;
}

function labelNames(issue: RawGitHubIssue | undefined): string[] {
  return (issue?.labels ?? []).map((l) =>
    (typeof l === 'string' ? l : (l?.name ?? '')).toLowerCase(),
  );
}

/**
 * "Is issue n open?" for the dependency check, asked of GitHub at most
 * once per issue. `open` (an open-issue list) answers without a call
 * when it is complete. A missing issue (deleted, a pull request,
 * another repo) doesn't hold anything back.
 */
function openLookup(
  client: IssueSyncClient,
  open?: { numbers: Set<number>; complete: boolean },
): (n: number) => Promise<boolean> {
  const seen = new Map<number, Promise<boolean>>();
  return (n) => {
    if (open?.numbers.has(n)) return Promise.resolve(true);
    if (open?.complete) return Promise.resolve(false);
    let p = seen.get(n);
    if (!p) {
      p = client.getIssueRaw(n).then((i) => i?.state === 'open');
      seen.set(n, p);
    }
    return p;
  };
}

/** Approved issues one sweep re-checks at most (each may cost GitHub calls). */
export const SWEEP_MAX = 25;

/**
 * Re-check approved open issues that the update-based reconcile can't
 * see change: ones whose dependencies closed (queue them), ones queued
 * while a dependency was reopened (take them back), and approved ones
 * that never got a task, e.g. labelled before the project's approval
 * label was set. `skip`: issues already synced in this pass.
 */
export async function sweepOpenIssues(args: {
  target: IssueSyncTarget;
  client: IssueSyncClient;
  store: IssueTaskStore;
  skip?: Set<number>;
  /**
   * Issue tasks this project's runs finished with a pull request: their
   * issues are closed first when the PR merged, so the issues waiting on
   * them are released in the same pass. Omitted: not checked.
   */
  mergeCandidates?: () => Promise<MergeCandidate[]>;
  /**
   * Issues just read as closed or deleted (the webhook's own issue, or the
   * closed issues the reconcile pass read). GitHub's open-issue list can
   * still show an issue for a moment after it closes; these count as
   * closed regardless, so their dependents aren't held again.
   */
  knownClosed?: Set<number>;
  logger?: Logger;
}): Promise<{ created: number; cancelled: number; reranked: number; closed: number } | null> {
  const { target, client, store } = args;
  if (!client.listOpenIssuesRaw) return null;
  const { issues, complete } = await client.listOpenIssuesRaw();
  const numbers = new Set(issues.map((i) => i.number));
  for (const n of args.knownClosed ?? []) numbers.delete(n);
  // Best-effort: a failure here (GitHub or the database) must not stop the sweep.
  let closed: number[] = [];
  if (args.mergeCandidates) {
    try {
      closed = await closeIssuesOfMergedPrs({
        target,
        client,
        openNumbers: numbers,
        candidates: await args.mergeCandidates(),
        logger: args.logger,
      });
    } catch (err) {
      args.logger?.warn(
        { projectId: target.projectId, err: (err as Error)?.message ?? String(err) },
        'issue sync: could not check merged pull requests',
      );
    }
  }
  const isOpen = openLookup(client, { numbers, complete });
  const approval = target.settings.approvalLabel.toLowerCase();
  const out = { created: 0, cancelled: 0, reranked: 0, closed: closed.length };
  let checked = 0;
  // Oldest first, so a planned sequence is queued in order.
  const approved = issues
    .filter(
      (i) => numbers.has(i.number) && !args.skip?.has(i.number) && labelNames(i).includes(approval),
    )
    .sort((a, b) => a.number - b.number);
  for (const issue of approved) {
    if (checked >= SWEEP_MAX) break;
    let waiting = false;
    for (const n of issueDependencies(issue.body, target.repoFullName, issue.number)) {
      if (await isOpen(n)) {
        waiting = true;
        break;
      }
    }
    const rows = await store.listForIssue(
      target.projectId,
      issueSourceKey(target.repoFullName, issue.number),
    );
    const queued = rows.some((r) => r.status === INTENT_STATUS_QUEUED);
    // A queued task out of place in the run order (the priority order or
    // the issue's milestone changed): fix its rank. No GitHub calls.
    if (queued && !waiting) {
      const rank = issueQueueRank(issue, target.settings.priorityOrder ?? []);
      for (const r of rows) {
        if (r.status === INTENT_STATUS_QUEUED && (r.queueRank ?? null) !== rank) {
          await store.updateBody(r.id, r.body, issue.html_url ?? null, rank);
          out.reranked++;
        }
      }
    }
    // Worth a sync: queued but waiting again, or ready and the sync would
    // create a task (never had one, or the sync itself cancelled it).
    const due = waiting
      ? queued
      : !queued &&
        planIssueTask({
          verdict: { queue: true, via: 'approval_label' },
          existing: rows,
          body: '',
          trigger: 'passive',
        }).kind === 'create';
    if (!due) continue;
    checked++;
    const r = await syncIssue({
      target,
      issue,
      gate: client.trust,
      store,
      trigger: 'passive',
      isOpen,
    });
    if (r.kind === 'create') out.created++;
    else if (r.kind === 'cancel') out.cancelled++;
  }
  return out;
}

/**
 * Handle one `issues` webhook (signature already verified by the API).
 * Returns the action taken per project, for logs and tests.
 */
export async function handleIssuesWebhook(
  payload: unknown,
  deps: IssueSyncDeps,
): Promise<Array<{ projectId: string; action: IssueTaskAction }>> {
  const p = (payload ?? {}) as IssuesWebhookPayload;
  const action = p.action ?? '';
  const number = Number(p.issue?.number);
  if (
    !SYNC_ACTIONS.has(action) ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    p.issue?.pull_request
  )
    return [];

  const targets = await (deps.loadTargets ?? routeIssuesWebhook)(p);
  const results: Array<{ projectId: string; action: IssueTaskAction }> = [];
  for (const target of targets) {
    const store = (deps.storeFor ?? prismaIssueTaskStore)(target.organizationId);
    const approval = target.settings.approvalLabel.toLowerCase();
    const inProgress = target.settings.inProgressLabel.toLowerCase();
    const labelEvent = action === 'labeled' || action === 'unlabeled';
    // Only the approval and in-progress labels change whether an issue is
    // queued; a budget profile's label changes its task's tag.
    const eventLabel = (p.label?.name ?? '').toLowerCase();
    const profileLabel = (target.budgetProfiles ?? []).some((b) => b.toLowerCase() === eventLabel);
    const priorityLabel = (target.settings.priorityOrder ?? []).some(
      (e) => e.toLowerCase() === eventLabel,
    );
    if (
      labelEvent &&
      eventLabel !== approval &&
      eventLabel !== inProgress &&
      !profileLabel &&
      !priorityLabel
    )
      continue;
    // Closing or reopening an issue can release or hold the issues that depend on it.
    const sweep = action === 'closed' || action === 'reopened' || action === 'deleted';

    // Skip the GitHub calls when nothing can change: no task for the
    // issue yet, no approval label on it, and either auto-queue is off
    // or the App opened it. Most issue traffic on a busy repo ends here.
    const hasApproval = labelNames(p.issue).includes(approval);
    const fromApp = (p.issue?.user?.login ?? '').toLowerCase().endsWith('[bot]');
    if (!sweep && !hasApproval && (!target.settings.autoQueueMaintainerIssues || fromApp)) {
      const sourceKey = issueSourceKey(target.repoFullName, number);
      const rows = await store.listForIssue(target.projectId, sourceKey);
      if (!rows.some((r) => r.status === INTENT_STATUS_QUEUED)) {
        results.push({
          projectId: target.projectId,
          action: { kind: 'none', reason: 'not_queued' },
        });
        continue;
      }
    }

    const client = await (deps.clientFor ?? issuesClientFor)(target);
    if (!client) {
      deps.logger.warn(
        { projectId: target.projectId },
        'issue sync: GitHub App not configured; skipping',
      );
      continue;
    }
    // Webhooks can arrive out of order: act on the issue as it is now.
    const current =
      action === 'deleted' || action === 'transferred' ? null : await client.getIssueRaw(number);
    const issue: RawGitHubIssue = current ?? {
      ...(p.issue as RawGitHubIssue),
      number,
      state: 'closed',
    };
    // Re-applying the approval label is a maintainer's explicit request.
    let trigger: IssueTrigger = 'passive';
    let labeledBy: GitHubActor | null = null;
    if (
      action === 'labeled' &&
      eventLabel === approval &&
      p.sender &&
      !(p.sender.login ?? '').endsWith('[bot]')
    ) {
      if (await client.trust.isTrustedActor(p.sender)) {
        trigger = 'explicit';
        labeledBy = p.sender;
      }
    }
    const result = await syncIssue({
      target,
      issue,
      gate: client.trust,
      store,
      trigger,
      labeledBy,
      isOpen: openLookup(client),
    });
    const swept = sweep
      ? await sweepOpenIssues({
          target,
          client,
          store,
          skip: new Set([number]),
          knownClosed: issue.state === 'open' ? undefined : new Set([number]),
        })
      : null;
    deps.logger.info(
      {
        projectId: target.projectId,
        issue: number,
        event: action,
        result: result.kind,
        ...(swept ?? {}),
      },
      'issue sync: webhook handled',
    );
    results.push({ projectId: target.projectId, action: result });
  }
  return results;
}

// ─── Reconcile ──────────────────────────────────────────────────────────

/** Issues one reconcile pass reads (a single GitHub page). */
export const RECONCILE_PAGE = 100;

export interface ReconcileResult {
  checked: number;
  created: number;
  updated: number;
  cancelled: number;
  /** Issues closed because the pull request a run opened for them merged. */
  closed?: number;
  /** Where the next pass should start. */
  nextSince: Date;
}

/**
 * Catch up on issue changes since `since` with one list call (oldest
 * update first). When the page is full, the next pass resumes from the
 * last issue read; otherwise from when this pass started.
 */
export async function reconcileProjectIssues(args: {
  target: IssueSyncTarget;
  since: Date;
  deps: IssueSyncDeps;
  now?: Date;
}): Promise<ReconcileResult | null> {
  const { target, since, deps } = args;
  const startedAt = args.now ?? new Date();
  const client = await (deps.clientFor ?? issuesClientFor)(target);
  if (!client) return null;
  const store = (deps.storeFor ?? prismaIssueTaskStore)(target.organizationId);
  const issues = await client.listIssuesUpdatedSince(since, RECONCILE_PAGE);
  const out: ReconcileResult = {
    checked: 0,
    created: 0,
    updated: 0,
    cancelled: 0,
    nextSince: startedAt,
  };
  const isOpen = openLookup(client);
  for (const issue of issues) {
    out.checked++;
    const r = await syncIssue({
      target,
      issue,
      gate: client.trust,
      store,
      trigger: 'passive',
      isOpen,
    });
    if (r.kind === 'create') out.created++;
    else if (r.kind === 'update_body') out.updated++;
    else if (r.kind === 'cancel') out.cancelled++;
  }
  const swept = await sweepOpenIssues({
    target,
    client,
    store,
    skip: new Set(issues.filter((i) => i.state === 'open').map((i) => i.number)),
    knownClosed: new Set(issues.filter((i) => i.state !== 'open').map((i) => i.number)),
    mergeCandidates: () => (deps.mergeCandidatesFor ?? prismaMergeCandidates)(target),
    logger: deps.logger,
  });
  if (swept) {
    out.closed = swept.closed;
    out.created += swept.created;
    out.cancelled += swept.cancelled;
    out.updated += swept.reranked;
  }
  if (issues.length >= RECONCILE_PAGE) {
    const last = issues[issues.length - 1]?.updated_at;
    const t = last ? new Date(last) : null;
    if (t && !Number.isNaN(t.getTime()) && t > since) out.nextSince = t;
  }
  return out;
}

/** Redis key holding where a project's next reconcile pass starts. */
export function reconcileCursorKey(projectId: string): string {
  return `mergecrew:issue-reconcile:${projectId}`;
}

/** First pass for a project (or after the cursor expired) looks back this far. */
export const RECONCILE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Each pass re-reads a little before the cursor to absorb clock skew. */
const RECONCILE_OVERLAP_MS = 2 * 60 * 1000;
const CURSOR_TTL_S = 7 * 24 * 60 * 60;

interface CursorStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
}

/** worker-cron's `reconcile` job for one project. */
export async function runReconcileJob(
  data: { organizationId?: string; projectId?: string },
  deps: IssueSyncDeps & { redis: CursorStore; loadTarget?: typeof loadIssueSyncTarget },
): Promise<ReconcileResult | null> {
  const { organizationId, projectId } = data;
  if (!organizationId || !projectId) return null;
  const target = await (deps.loadTarget ?? loadIssueSyncTarget)(organizationId, projectId);
  if (!target) return null;
  const now = new Date();
  const raw = await deps.redis.get(reconcileCursorKey(projectId));
  const cursor = raw ? new Date(raw) : null;
  const since =
    cursor && !Number.isNaN(cursor.getTime())
      ? new Date(cursor.getTime() - RECONCILE_OVERLAP_MS)
      : new Date(now.getTime() - RECONCILE_LOOKBACK_MS);
  const result = await reconcileProjectIssues({ target, since, deps, now });
  if (!result) return null;
  await deps.redis.set(
    reconcileCursorKey(projectId),
    result.nextSince.toISOString(),
    'EX',
    CURSOR_TTL_S,
  );
  if (result.created || result.updated || result.cancelled || result.closed) {
    deps.logger.info(
      { projectId, ...result, nextSince: result.nextSince.toISOString() },
      'issue sync: reconciled',
    );
  }
  return result;
}
