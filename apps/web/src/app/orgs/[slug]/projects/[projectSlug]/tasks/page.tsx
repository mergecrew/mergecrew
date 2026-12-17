import Link from 'next/link';
import { FileText, Folder } from 'lucide-react';
import { splitTaskBody } from '@mergecrew/domain';
import { api, apiOr404 } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { hasRole } from '@/lib/role';
import { relativeTime } from '@/lib/format';
import { taskIssueLink, taskStatus } from '@/lib/tasks';
import { Card, CardHead, Chip, PageHead } from '@/components/ui';
import { LocalTime } from '@/components/local-time';
import { NewTaskForm } from './new-task-form';
import { CancelTaskButton } from './cancel-task-button';
import { RunNowDialog } from '@/components/run-now-dialog';
import { runNowDisabledReason, type RunReadiness } from '@/lib/run-readiness';

type Project = {
  name: string;
  demo?: boolean;
  connectedRepo?: { repoFullName: string } | null;
  deployTargets?: Array<{ kind: 'dev' | 'staging' | 'prod' }>;
  runsPausedAt?: string | null;
  /** Whether runs can start, and why not (the same check as the overview's Run now). */
  readiness?: RunReadiness | null;
};

type Task = {
  id: string;
  body: string;
  status: string;
  contextPaths?: string[];
  sourceKey?: string | null;
  issueUrl?: string | null;
  issueNumber?: number | null;
  cancelReason?: string | null;
  /** Run order from the issue tracker's priority order; null runs after ranked tasks. */
  queueRank?: number | null;
  createdAt: string;
  submittedBy?: string | null;
  pickedUpRun?: { id: string; status: string; startedAt?: string | null; finishedAt?: string | null } | null;
};

type Options = {
  budgetProfiles: string[];
  repo: { repoFullName: string; ref: string; provider: string } | null;
};

const HISTORY_LIMIT = 30;
const TITLE_CLIP = 160;

export default async function TasksPage({
  params,
}: {
  params: Promise<{ slug: string; projectSlug: string }>;
}) {
  const { slug, projectSlug } = await params;
  const session = await requireSession();
  const base = `/v1/orgs/${slug}/projects/${projectSlug}`;

  const [project, tasksRes, options, canWrite] = await Promise.all([
    apiOr404<Project>(base, { session }),
    api<{ items: Task[] }>(`${base}/intent-inbox`, { session }).catch(() => null),
    api<Options>(`${base}/intent-inbox/options`, { session }).catch(() => null),
    hasRole(slug, session, 'operator'),
  ]);

  const tasks = tasksRes?.items ?? [];
  // The order runs take them in (QUEUED_TASK_ORDER): ranked tasks by
  // rank, then the rest oldest first.
  const queued = tasks
    .filter((t) => t.status === 'queued')
    .sort((a, b) => {
      const ra = a.queueRank ?? null;
      const rb = b.queueRank ?? null;
      if (ra !== rb) {
        if (ra === null) return 1;
        if (rb === null) return -1;
        return ra - rb;
      }
      return a.createdAt.localeCompare(b.createdAt);
    });
  const history = tasks.filter((t) => t.status !== 'queued').slice(0, HISTORY_LIMIT);

  const runNowBlockedReason = project.readiness
    ? runNowDisabledReason(project.readiness)
    : 'Run status is unavailable right now.';
  const pickerRepo = options?.repo && options.repo.provider === 'github' ? options.repo.repoFullName : null;

  return (
    <main className="mx-auto max-w-[1080px] px-4 py-5 sm:px-9 sm:py-7">
      <PageHead
        crumb={[
          { label: slug, href: `/orgs/${slug}` },
          { label: project.name, href: `/orgs/${slug}/projects/${projectSlug}` },
          { label: 'Tasks' },
        ]}
        title="Tasks"
        meta={
          <span>
            Tell mergecrew what to work on. Each run takes the next queued task (the oldest, unless
            the issue tracker sets a priority order), plans it, writes the code and opens a pull
            request.
          </span>
        }
      />

      <div className="flex flex-col gap-6">
        {canWrite && !project.demo ? (
          <Card className="p-0">
            <CardHead title="New task" />
            <div className="p-[18px]">
              <NewTaskForm
                slug={slug}
                projectSlug={projectSlug}
                repoFullName={pickerRepo}
                budgetProfiles={options?.budgetProfiles ?? []}
                canRunNow={runNowBlockedReason === null}
                runNowBlockedReason={runNowBlockedReason}
              />
            </div>
          </Card>
        ) : (
          <Card>
            <p className="m-0 text-[13px] text-muted">
              {project.demo
                ? 'This is a read-only demo project, so you can’t add tasks here.'
                : 'You can see the queue, but adding or cancelling tasks needs the operator role in this organization.'}
            </p>
          </Card>
        )}

        <section aria-labelledby="queue-heading">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2
              id="queue-heading"
              className="m-0 font-mono text-[11px] font-normal uppercase tracking-widest text-muted"
            >
              Up next · {queued.length} queued
            </h2>
            <div className="flex flex-wrap items-center gap-3">
              {queued.length > 1 && (
                <span className="text-[12px] text-muted">Picked up in this order, one per run.</span>
              )}
              {canWrite && !project.demo && runNowBlockedReason === null && (
                <RunNowDialog slug={slug} projectSlug={projectSlug} label="Run now…" size="sm" />
              )}
            </div>
          </div>
          <Card className="p-0">
            {tasksRes === null ? (
              <p className="m-0 p-4 text-[13px] text-energy-deep" role="alert">
                Couldn’t load the task queue. Refresh to try again.
              </p>
            ) : queued.length === 0 ? (
              <p className="m-0 p-4 text-[13px] text-muted">
                Nothing queued.{canWrite && !project.demo ? ' Add a task above to tell mergecrew what to do next.' : ''}
              </p>
            ) : (
              <ol className="m-0 list-none p-0">
                {queued.map((t, i) => (
                  <TaskRow
                    key={t.id}
                    task={t}
                    position={i + 1}
                    last={i === queued.length - 1}
                    slug={slug}
                    projectSlug={projectSlug}
                    canCancel={canWrite && !project.demo}
                  />
                ))}
              </ol>
            )}
          </Card>
        </section>

        {history.length > 0 && (
          <section aria-labelledby="history-heading">
            <h2
              id="history-heading"
              className="m-0 mb-3 font-mono text-[11px] font-normal uppercase tracking-widest text-muted"
            >
              Earlier tasks
            </h2>
            <Card className="p-0">
              <ul className="m-0 list-none p-0">
                {history.map((t, i) => (
                  <TaskRow
                    key={t.id}
                    task={t}
                    last={i === history.length - 1}
                    slug={slug}
                    projectSlug={projectSlug}
                    canCancel={false}
                  />
                ))}
              </ul>
            </Card>
          </section>
        )}
      </div>
    </main>
  );
}

function TaskRow({
  task,
  position,
  last,
  slug,
  projectSlug,
  canCancel,
}: {
  task: Task;
  position?: number;
  last: boolean;
  slug: string;
  projectSlug: string;
  canCancel: boolean;
}) {
  const { budgetTag, title: rawTitle, description: rawDescription } = splitTaskBody(task.body);
  const clipped = rawTitle.length > TITLE_CLIP;
  const title = clipped ? `${rawTitle.slice(0, TITLE_CLIP).trimEnd()}…` : rawTitle;
  const details = clipped ? [rawTitle, rawDescription].filter(Boolean).join('\n\n') : rawDescription;
  const status = taskStatus(task.status, task.pickedUpRun?.status, task.cancelReason);
  const paths = task.contextPaths ?? [];
  const source = sourceLabel(task.sourceKey);
  const issue = taskIssueLink(task);

  return (
    <li className={last ? '' : 'border-b border-hair-2'}>
      <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start">
        {position !== undefined && (
          <span
            className="hidden h-[24px] min-w-[24px] items-center justify-center bg-bg font-mono text-[11.5px] text-ink-2 sm:inline-flex"
            aria-label={`Position ${position}`}
          >
            {position}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="wrap-break-word text-[14px] font-medium leading-[1.4] text-ink">
            {position !== undefined && <span className="mr-1 font-mono text-[12px] text-muted sm:hidden">{position}.</span>}
            {title || <span className="text-muted">(no title)</span>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
            <span title={task.createdAt}>
              Added {relativeTime(task.createdAt)}
              {task.submittedBy ? ` by ${task.submittedBy}` : source ? ` by ${source}` : ''}
            </span>
            {budgetTag && <Chip>budget: {budgetTag}</Chip>}
            {issue && (
              <a
                href={issue.href}
                target="_blank"
                rel="noreferrer"
                className="text-accent no-underline hover:underline"
                aria-label={`GitHub issue${issue.number ? ` #${issue.number}` : ''}, opens in a new tab`}
              >
                issue {issue.number ? `#${issue.number}` : 'on GitHub'} ↗
              </a>
            )}
          </div>
          {paths.length > 0 && (
            <ul className="m-0 mt-2 flex list-none flex-wrap gap-[6px] p-0" aria-label="Context from the repo">
              {paths.map((p) => (
                <li
                  key={p}
                  className="inline-flex max-w-full items-center gap-1 border border-hair bg-bg px-[8px] py-[2px] font-mono text-[11.5px] text-ink-2"
                >
                  {p.endsWith('/') ? (
                    <Folder className="h-[12px] w-[12px] shrink-0" aria-hidden />
                  ) : (
                    <FileText className="h-[12px] w-[12px] shrink-0" aria-hidden />
                  )}
                  <span className="min-w-0 break-all">{p}</span>
                </li>
              ))}
            </ul>
          )}
          {details && (
            <details className="mt-2 text-[13px]">
              <summary className="cursor-pointer text-accent">
                {clipped ? 'Show full text' : 'Show details'}
              </summary>
              <div className="mt-2 whitespace-pre-wrap wrap-break-word border-l-2 border-hair pl-3 text-ink-2">
                {details}
              </div>
            </details>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:flex-col sm:items-end">
          <span title={status.hint}>
            <Chip kind={status.kind}>{status.label}</Chip>
          </span>
          {task.pickedUpRun && (
            <Link
              href={`/orgs/${slug}/projects/${projectSlug}/runs/${task.pickedUpRun.id}`}
              className="text-[12.5px] text-accent no-underline hover:underline"
            >
              Open run
              {task.pickedUpRun.startedAt ? (
                <>
                  {' '}· <LocalTime value={task.pickedUpRun.startedAt} format="datetime" />
                </>
              ) : null}{' '}
              →
            </Link>
          )}
          {canCancel && task.status === 'queued' && (
            <CancelTaskButton slug={slug} projectSlug={projectSlug} intentId={task.id} title={title} />
          )}
        </div>
      </div>
    </li>
  );
}

function sourceLabel(sourceKey?: string | null): string | null {
  if (!sourceKey) return null;
  if (sourceKey.startsWith('sentry:')) return 'Sentry';
  if (sourceKey.startsWith('bug-triage:')) return 'bug triage';
  if (sourceKey.startsWith('github:issue:')) return 'a GitHub issue';
  return null;
}
