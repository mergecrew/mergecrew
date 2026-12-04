'use client';

import { useState, useTransition } from 'react';
import { ToggleRow } from '@/components/ui';
import { updateProjectAction } from './settings-actions';

export function DryRunForm({
  slug,
  projectSlug,
  initialDryRun,
  canEdit,
}: {
  slug: string;
  projectSlug: string;
  initialDryRun: boolean;
  canEdit: boolean;
}) {
  const [enabled, setEnabled] = useState(initialDryRun);
  const [pending, startTransition] = useTransition();

  const setTo = (next: boolean) => {
    if (!canEdit || pending) return;
    setEnabled(next);
    startTransition(async () => {
      await updateProjectAction(slug, projectSlug, { dryRun: next });
    });
  };

  return (
    <div className="space-y-3">
      <ToggleRow
        label="Dry-run mode"
        desc={
          <>
            Agents still run and produce changesets, but nothing leaves Mergecrew: no{' '}
            <code className="font-mono text-[12px] text-ink">git push</code>, pull request or
            deploy. Agent tools that push, open pull requests, deploy, post messages or write to the
            issue tracker are skipped, and issues a run picks up aren&apos;t labeled or commented
            on. Use this for the first week on a new repo, or any time you want to evaluate the
            agent loop without remote side-effects.
          </>
        }
        value={enabled}
        onChange={setTo}
      />
      {enabled && (
        <div className="border border-warn bg-warn/20 p-3 text-[12.5px] text-ink">
          Dry-run is <strong>on</strong>. Runs started from now on produce changesets with a{' '}
          <code className="font-mono text-[12px]">DRY RUN</code> badge; a run already in progress
          keeps the mode it started with. To ship a change for real, turn dry-run off and run the
          task again.
        </div>
      )}
      <p className="m-0 text-[12px] text-muted">
        <a
          href="https://github.com/mergecrew/mergecrew/blob/main/docs/guardrails.md#dry-run"
          target="_blank"
          rel="noreferrer"
          className="text-accent underline-offset-[3px] hover:underline"
        >
          Learn more about dry-run mode →
        </a>
      </p>
      {!canEdit && <p className="m-0 text-[12px] text-muted">Only operators can change this.</p>}
    </div>
  );
}
