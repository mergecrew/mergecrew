'use client';

import { useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { TRACKERS, isOfferedTracker, trackerNote } from '@/lib/trackers';
import { upsertTrackerAction, deleteTrackerAction, testTrackerAction } from './tracker-actions';

/** Mirrors `DEFAULT_APPROVAL_LABEL` in @mergecrew/domain (github-trust). */
const DEFAULT_APPROVAL_LABEL = 'mergecrew:ready';
/** Mirrors `DEFAULT_PROPOSED_LABEL` in @mergecrew/domain (github-issue-intake). */
const DEFAULT_PROPOSED_LABEL = 'mergecrew:proposed';
/** Mirrors `DEFAULT_IN_PROGRESS_LABEL` in @mergecrew/domain (github-issue-intake). */
const DEFAULT_IN_PROGRESS_LABEL = 'mergecrew:in-progress';
/** Mirrors `DEFAULT_NEEDS_OWNER_LABEL` in @mergecrew/domain (github-issue-intake). */
const DEFAULT_NEEDS_OWNER_LABEL = 'mergecrew:needs-owner';
/** Mirrors `DEFAULT_MAX_ISSUES_PER_RUN` / `MAX_ISSUES_PER_RUN_LIMIT` in @mergecrew/domain. */
const DEFAULT_MAX_ISSUES_PER_RUN = 5;
const MAX_ISSUES_PER_RUN_LIMIT = 50;

const INPUT_CLASS =
  'mt-2 w-full border border-hair bg-paper-2 px-3 py-[7px] text-[13.5px] text-ink outline-hidden transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] font-mono';

interface TrackerState {
  id: string;
  adapterId: string;
  config: Record<string, unknown>;
  hasToken: boolean;
}

export function TrackerForm({
  slug,
  projectSlug,
  initial,
  connectedRepoFullName,
}: {
  slug: string;
  projectSlug: string;
  initial: TrackerState | null;
  /** GitHub Issues can only track the connected repo; prefill it. */
  connectedRepoFullName?: string | null;
}) {
  // A saved tracker the picker no longer offers (Linear) starts the form
  // on GitHub Issues, so saving switches the project to it.
  const savedOffered = isOfferedTracker(initial?.adapterId);
  const note = trackerNote(initial?.adapterId);
  const [adapterId, setAdapterId] = useState<string>(
    savedOffered ? initial!.adapterId : 'github-issues',
  );
  const [repoFullName, setRepoFullName] = useState(
    String(initial?.config?.repoFullName ?? connectedRepoFullName ?? ''),
  );
  const [approvalLabel, setApprovalLabel] = useState(String(initial?.config?.approvalLabel ?? ''));
  const [proposedLabel, setProposedLabel] = useState(String(initial?.config?.proposedLabel ?? ''));
  const [inProgressLabel, setInProgressLabel] = useState(
    String(initial?.config?.inProgressLabel ?? ''),
  );
  const [needsOwnerLabel, setNeedsOwnerLabel] = useState(
    String(initial?.config?.needsOwnerLabel ?? ''),
  );
  const [autoQueue, setAutoQueue] = useState(initial?.config?.autoQueueMaintainerIssues === true);
  const [queueBacklog, setQueueBacklog] = useState(initial?.config?.queueBacklogIssues === true);
  const [maxIssues, setMaxIssues] = useState(
    initial?.config?.maxIssuesPerRun == null ? '' : String(initial.config.maxIssuesPerRun),
  );
  const [priorityOrder, setPriorityOrder] = useState(
    Array.isArray(initial?.config?.priorityOrder)
      ? (initial.config.priorityOrder as string[]).join('\n')
      : '',
  );
  const [token, setToken] = useState('');
  const [testResult, setTestResult] = useState<
    null | { ok: true; sample?: unknown } | { ok: false; error: string }
  >(null);
  const [pending, startTransition] = useTransition();

  const isGithub = adapterId === 'github-issues';

  const onSave = () => {
    setTestResult(null);
    startTransition(async () => {
      const config: Record<string, unknown> = isGithub
        ? {
            ...(savedOffered ? initial?.config : {}),
            repoFullName,
            approvalLabel: approvalLabel.trim(),
            proposedLabel: proposedLabel.trim(),
            inProgressLabel: inProgressLabel.trim(),
            needsOwnerLabel: needsOwnerLabel.trim(),
            autoQueueMaintainerIssues: autoQueue,
            queueBacklogIssues: queueBacklog,
            maxIssuesPerRun: maxIssues.trim() === '' ? null : Number(maxIssues),
            priorityOrder: priorityOrder
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean),
          }
        : {};
      await upsertTrackerAction(slug, projectSlug, {
        adapterId,
        config,
        token: token || undefined,
      });
      setToken('');
    });
  };

  const onDelete = () => {
    setTestResult(null);
    startTransition(async () => {
      await deleteTrackerAction(slug, projectSlug);
    });
  };

  const onTest = () => {
    startTransition(async () => {
      const r = await testTrackerAction(slug, projectSlug);
      setTestResult(r as any);
    });
  };

  return (
    <div className="space-y-3">
      {initial && (
        <div className="rounded bg-bg p-2 text-xs ">
          <div>
            <span className="text-muted">Currently configured:</span>{' '}
            <span className="font-mono">{initial.adapterId}</span>
            {initial.config?.repoFullName ? (
              <>
                {' '}
                · <span className="font-mono">{String(initial.config.repoFullName)}</span>
              </>
            ) : null}
          </div>
          <div className="text-muted">
            Token:{' '}
            <span
              className={
                initial.hasToken || initial.adapterId === 'github-issues'
                  ? 'text-green-700 dark:text-green-300'
                  : 'text-rose-700 dark:text-rose-300'
              }
            >
              {initial.hasToken
                ? 'stored'
                : initial.adapterId === 'github-issues'
                  ? 'none (uses the GitHub App)'
                  : 'missing'}
            </span>
          </div>
          {note && <div className="mt-1 text-rose-700 dark:text-rose-300">{note}</div>}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="block text-ink-2">Adapter</span>
          <select
            className="mt-2 w-full border border-hair bg-paper-2 px-3 py-[7px] text-[13.5px] text-ink outline-hidden transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] "
            value={adapterId}
            onChange={(e) => setAdapterId(e.target.value)}
          >
            {TRACKERS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>

        {isGithub && (
          <label className="text-sm">
            <span className="block text-ink-2">Repository (owner/repo)</span>
            <input
              className="mt-2 w-full border border-hair bg-paper-2 px-3 py-[7px] text-[13.5px] text-ink outline-hidden transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] font-mono "
              placeholder={connectedRepoFullName ?? 'acme/webapp'}
              value={repoFullName}
              onChange={(e) => setRepoFullName(e.target.value)}
            />
          </label>
        )}
      </div>

      {isGithub && (
        <div className="space-y-2">
          <label className="block text-sm">
            <span className="block text-ink-2">Approval label (trusted-only intake)</span>
            <input
              className="mt-2 w-full border border-hair bg-paper-2 px-3 py-[7px] text-[13.5px] text-ink outline-hidden transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] font-mono sm:w-1/2"
              placeholder={DEFAULT_APPROVAL_LABEL}
              maxLength={50}
              value={approvalLabel}
              onChange={(e) => setApprovalLabel(e.target.value)}
            />
          </label>
          <p className="text-xs text-muted">
            Agents only work on issues and pull requests that were opened by someone with admin,
            maintain or write access to the repo (or by mergecrew itself), or that carry the{' '}
            <span className="font-mono">{approvalLabel.trim() || DEFAULT_APPROVAL_LABEL}</span> label
            added by such a person. A label added by anyone else doesn&apos;t count. Comments from
            other users are hidden from agents. If GitHub can&apos;t confirm who someone is, the item
            is skipped.
          </p>
        </div>
      )}

      {isGithub && (
        <fieldset className="space-y-3 border-t border-hair pt-3">
          <legend className="text-sm text-ink-2">Issues as the backlog</legend>
          <p className="text-xs text-muted">
            A maintainer adding the{' '}
            <span className="font-mono">{approvalLabel.trim() || DEFAULT_APPROVAL_LABEL}</span> label
            to an issue queues it as a task. Closing the issue, removing the label or assigning the
            issue to someone cancels a task no run has picked up yet, and editing the issue updates
            it. Labelling only queues work: runs
            still start only from <strong>Run now</strong> or the project&apos;s schedule, and nothing
            starts while runs are paused.
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={autoQueue}
              onChange={(e) => setAutoQueue(e.target.checked)}
            />
            <span>
              <span className="block text-ink-2">Auto-queue issues opened by maintainers</span>
              <span className="block text-xs text-muted">
                Off by default. When on, every issue opened by someone with admin, maintain or write
                access is queued without the label.
              </span>
            </span>
          </label>
          <label className="block text-sm">
            <span className="block text-ink-2">Proposed label</span>
            <input
              className={`${INPUT_CLASS} sm:w-1/2`}
              placeholder={DEFAULT_PROPOSED_LABEL}
              maxLength={50}
              value={proposedLabel}
              onChange={(e) => setProposedLabel(e.target.value)}
            />
            <span className="mt-1 block text-xs text-muted">
              Issues agents file get this label and are never queued on their own: a maintainer adds
              the approval label to accept one.
            </span>
          </label>
          <label className="block text-sm">
            <span className="block text-ink-2">In-progress label</span>
            <input
              className={`${INPUT_CLASS} sm:w-1/2`}
              placeholder={DEFAULT_IN_PROGRESS_LABEL}
              maxLength={50}
              value={inProgressLabel}
              onChange={(e) => setInProgressLabel(e.target.value)}
            />
            <span className="mt-1 block text-xs text-muted">
              Added to an issue when a run picks it up, so people and other agents can see it&apos;s
              taken. It comes off if the run fails, is cancelled or ends without a pull request, and
              stays while its pull request is open. Issues that are assigned or already carry this
              label are never queued, and a run that finds its issue taken stops. Must differ from
              the approval and proposed labels.
            </span>
          </label>
          <label className="block text-sm">
            <span className="block text-ink-2">Needs-owner label</span>
            <input
              className={`${INPUT_CLASS} sm:w-1/2`}
              placeholder={DEFAULT_NEEDS_OWNER_LABEL}
              maxLength={50}
              value={needsOwnerLabel}
              onChange={(e) => setNeedsOwnerLabel(e.target.value)}
            />
            <span className="mt-1 block text-xs text-muted">
              Added when a run stops because the task can&apos;t be done as written (PLAN_GAP). The
              run&apos;s comment quotes what&apos;s missing and the approval label comes off: answer
              on the issue, then add the approval label again to queue it. Must differ from the
              other labels.
            </span>
          </label>
          <label className="block text-sm">
            <span className="block text-ink-2">Most issues an agent run may file</span>
            <input
              type="number"
              min={0}
              max={MAX_ISSUES_PER_RUN_LIMIT}
              step={1}
              className={`${INPUT_CLASS} sm:w-1/4`}
              placeholder={String(DEFAULT_MAX_ISSUES_PER_RUN)}
              value={maxIssues}
              onChange={(e) => setMaxIssues(e.target.value)}
            />
            <span className="mt-1 block text-xs text-muted">
              Agents file follow-ups as issues instead of editing backlog files. A run stops filing
              after this many, and an issue whose title matches an open issue isn&apos;t filed. 0
              turns filing off. When nothing is queued, a run on a project with earlier runs writes
              the backlog instead of code: it files up to this many well-scoped issues and stops.
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={queueBacklog}
              onChange={(e) => setQueueBacklog(e.target.checked)}
            />
            <span>
              <span className="block text-ink-2">Queue the issues backlog runs file</span>
              <span className="block text-xs text-muted">
                Off by default: issues a backlog run files get the proposed label and wait for a
                maintainer. When on, they also get the approval label and are queued (this repo and
                project only; &quot;Depends on&quot; lines and the priority order still apply).{' '}
                <strong>This lets the agents feed their own queue</strong>: later runs work on
                issues no person reviewed.
              </span>
            </span>
          </label>
          <label className="block text-sm">
            <span className="block text-ink-2">Priority order</span>
            <textarea
              rows={5}
              className={`${INPUT_CLASS} font-mono`}
              placeholder={'Mobile web\nPhone performance\nbug'}
              value={priorityOrder}
              onChange={(e) => setPriorityOrder(e.target.value)}
            />
            <span className="mt-1 block text-xs text-muted">
              Milestone titles or label names, one per line, most important first. Runs take queued
              issues matching an earlier line first, lowest issue number first. Everything else
              (other issues and tasks typed here) comes after, oldest first. Leave blank to take the
              oldest task first.
            </span>
          </label>
        </fieldset>
      )}

      <label className="block text-sm">
        <span className="block text-ink-2">
          {isGithub
            ? 'GitHub token (optional: PAT with repo / public_repo scope, or installation token)'
            : 'API key'}
          {initial?.hasToken && savedOffered && (
            <span className="ml-2 text-xs text-muted-2">— leave blank to keep existing</span>
          )}
        </span>
        <input
          type="password"
          className="mt-2 w-full border border-hair bg-paper-2 px-3 py-[7px] text-[13.5px] text-ink outline-hidden transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] font-mono "
          placeholder={initial?.hasToken && savedOffered ? '••••••••' : 'paste token here'}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        {isGithub && (
          <span className="mt-1 block text-xs text-muted">
            Create one at{' '}
            <a
              className="underline"
              href="https://github.com/settings/tokens?type=beta"
              target="_blank"
              rel="noreferrer"
            >
              github.com/settings/tokens
            </a>{' '}
            with read access to issues. Without a token, runs and Test connection use the GitHub App
            installation of the connected repository.
          </span>
        )}
      </label>

      <div className="flex flex-wrap gap-2">
        <Button onClick={onSave} disabled={pending} variant="primary">
          {initial ? 'Save changes' : 'Configure tracker'}
        </Button>
        {initial && savedOffered && (
          <Button onClick={onTest} disabled={pending} variant="secondary">
            Test connection
          </Button>
        )}
        {initial && (
          <Button onClick={onDelete} disabled={pending} variant="secondary">
            Remove
          </Button>
        )}
      </div>

      {testResult && (
        <div
          className={`rounded p-2 text-xs ${
            testResult.ok
              ? 'bg-green-50 text-green-800 dark:bg-green-900/20 dark:text-green-300'
              : 'bg-rose-50 text-rose-800 dark:bg-rose-900/20 dark:text-rose-300'
          }`}
        >
          {testResult.ok ? (
            <>
              <div className="font-semibold">Connection OK.</div>
              {Array.isArray((testResult as any).sample) &&
              (testResult as any).sample.length > 0 ? (
                <ul className="mt-1 space-y-0.5">
                  {(
                    (testResult as any).sample as Array<{
                      id: string;
                      title: string;
                      status?: string;
                    }>
                  ).map((it) => (
                    <li key={it.id} className="font-mono">
                      #{it.id} · {it.title}
                      {it.status ? ` (${it.status})` : ''}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="mt-1 italic">No issues returned (repo may be empty).</div>
              )}
            </>
          ) : (
            <>
              <div className="font-semibold">Connection failed.</div>
              <div className="mt-1 font-mono">{(testResult as any).error}</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
