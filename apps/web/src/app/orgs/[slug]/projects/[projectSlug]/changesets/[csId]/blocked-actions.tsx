'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button, LinkButton } from '@/components/ui';
import {
  ACTION_COPY,
  blockedPatchDownloadHref,
  describeLimitChange,
  type BlockedAction,
  type RaisedLimits,
} from '@/lib/blocked-changeset';
import {
  blockedChangesetAction,
  raiseBlastRadiusLimitsAction,
  type BlockedActionKind,
} from './actions';

/** Actions that change something, so they sit behind a confirmation. */
type ConfirmAction = Exclude<BlockedAction, 'open_settings' | 'download_patch'>;

const CONFIRM: Record<ConfirmAction, { title: string; yes: string; busy: string }> = {
  open_pr: {
    title: 'Open a pull request for a change the guardrails blocked?',
    yes: 'Yes, open the draft pull request',
    busy: 'Opening…',
  },
  raise_limit: {
    title: 'Raise the size limit for this project?',
    yes: 'Yes, raise the limit',
    busy: 'Saving…',
  },
  run_again: { title: 'Queue the task again?', yes: 'Yes, run it again', busy: 'Queuing…' },
  dismiss: { title: 'Dismiss this change?', yes: 'Yes, dismiss', busy: 'Dismissing…' },
};

const API_KIND: Record<'open_pr' | 'run_again' | 'dismiss', BlockedActionKind> = {
  open_pr: 'open-pr',
  run_again: 'run-again',
  dismiss: 'dismiss',
};

/** Buttons for a blocked changeset (admins only), each behind a confirmation. */
export function BlockedActions({
  slug,
  projectSlug,
  csId,
  actions,
  limits,
  settingsHref,
  deniedPathsTouched,
}: {
  slug: string;
  projectSlug: string;
  csId: string;
  actions: BlockedAction[];
  /** New size limits for "Raise the limit", when offered. */
  limits: RaisedLimits | null;
  settingsHref: string;
  /** Workflow files are in the change: GitHub may refuse the push. */
  deniedPathsTouched: string[];
}) {
  const [confirming, setConfirming] = useState<ConfirmAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [raised, setRaised] = useState(false);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const run = (action: ConfirmAction) => {
    setError(null);
    startTransition(async () => {
      if (action === 'raise_limit') {
        const r = await raiseBlastRadiusLimitsAction(slug, projectSlug, csId, {
          maxFilesChanged: limits?.maxFilesChanged?.to,
          maxLinesChanged: limits?.maxLinesChanged?.to,
        });
        if (!r.ok) return setError(r.error);
        setConfirming(null);
        setRaised(true);
        setNotice(
          'Limit raised. Run the task again so the agents redo the change under the new limit.',
        );
        router.refresh();
        return;
      }
      const r = await blockedChangesetAction(slug, projectSlug, csId, API_KIND[action]);
      if (!r.ok) return setError(r.error);
      setConfirming(null);
      setNotice(
        action === 'open_pr'
          ? 'Draft pull request opened. It waits for approval before anything merges.'
          : action === 'run_again'
            ? r.data.alreadyQueued
              ? 'The task was already in the queue. This change is dismissed.'
              : 'Task queued again. The next run picks it up.'
            : 'Dismissed.',
      );
      router.refresh();
    });
  };

  const workflows = deniedPathsTouched.filter((p) => p.startsWith('.github/workflows/'));
  const downloadHref = blockedPatchDownloadHref(slug, projectSlug, csId);
  const visible = actions.filter((a) => a !== 'raise_limit' || !raised);
  const buttons = raised && actions.includes('run_again') ? (['run_again'] as const) : visible;

  return (
    <div className="space-y-3 text-ink">
      {notice && (
        <p
          className="m-0 border border-positive bg-positive-soft p-2 text-[12.5px] text-positive-deep"
          role="status"
        >
          {notice}
        </p>
      )}
      {confirming ? (
        <div className="border border-energy bg-paper p-4 text-[13px]">
          <p className="m-0 font-medium">{CONFIRM[confirming].title}</p>
          <p className="m-0 mt-1 text-ink-2">{ACTION_COPY[confirming].explain}</p>
          {confirming === 'raise_limit' && limits && (
            <ul className="m-0 mt-2 list-none p-0 font-mono text-[12.5px]">
              {describeLimitChange(limits).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
          {confirming === 'open_pr' && workflows.length > 0 && (
            <p className="m-0 mt-2 text-ink-2" data-testid="workflow-warning">
              It changes GitHub Actions workflow files. GitHub refuses that push unless the
              Mergecrew GitHub App has the Workflows permission. If it doesn&apos;t,{' '}
              <a href={downloadHref} download className="text-accent underline">
                download the patch
              </a>{' '}
              and apply it yourself.
            </p>
          )}
          {error && (
            <p
              className="mt-2 border border-energy bg-energy-soft p-2 text-[12px] text-energy-deep"
              role="alert"
            >
              {error}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              variant={confirming === 'dismiss' ? 'secondary' : 'danger'}
              size="sm"
              onClick={() => run(confirming)}
              disabled={pending}
            >
              {pending ? CONFIRM[confirming].busy : CONFIRM[confirming].yes}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setConfirming(null)}
              disabled={pending}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2">
          {buttons.map((a) => (
            <li key={a} className="border border-hair bg-paper p-3">
              {a === 'open_settings' ? (
                <LinkButton href={settingsHref} variant="ghost" size="sm">
                  {ACTION_COPY[a].label}
                </LinkButton>
              ) : a === 'download_patch' ? (
                <a
                  href={downloadHref}
                  download
                  className="inline-flex items-center border border-ink bg-transparent px-3 py-[5px] text-[12.5px] font-medium text-ink no-underline hover:bg-paper-2"
                >
                  {ACTION_COPY[a].label}
                </a>
              ) : (
                <Button
                  variant={a === 'dismiss' ? 'ghost' : a === 'open_pr' ? 'danger' : 'accent'}
                  size="sm"
                  onClick={() => {
                    setError(null);
                    setConfirming(a);
                  }}
                  disabled={pending}
                >
                  {ACTION_COPY[a].label}
                </Button>
              )}
              <p className="m-0 mt-2 text-[12px] leading-[1.5] text-ink-2">
                {ACTION_COPY[a].explain}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
