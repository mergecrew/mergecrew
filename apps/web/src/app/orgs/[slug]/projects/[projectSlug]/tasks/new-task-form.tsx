'use client';

import { useId, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Input } from '@/components/ui';
import { createTaskAction } from './actions';
import { ContextPicker } from './context-picker';

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 20_000;
const MAX_PATHS = 20;

/**
 * "New task": what mergecrew should work on next. Queues an intent; the
 * next run's Planner takes the oldest queued one and reads the picked
 * repo files first.
 */
export function NewTaskForm({
  slug,
  projectSlug,
  repoFullName,
  budgetProfiles,
  canRunNow,
  runNowBlockedReason,
}: {
  slug: string;
  projectSlug: string;
  /** Null when no (GitHub) repo is connected: no context picker. */
  repoFullName: string | null;
  budgetProfiles: string[];
  canRunNow: boolean;
  runNowBlockedReason: string | null;
}) {
  const router = useRouter();
  const ids = { title: useId(), desc: useId(), descHelp: useId(), profile: useId(), ctx: useId(), runNow: useId() };
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [paths, setPaths] = useState<string[]>([]);
  const [profile, setProfile] = useState('');
  const [runNow, setRunNow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (!title.trim()) {
      setError('Give the task a short title.');
      return;
    }
    startTransition(async () => {
      const r = await createTaskAction(slug, projectSlug, {
        title: title.trim(),
        description,
        contextPaths: paths,
        budgetProfile: profile || null,
        runNow: runNow && canRunNow,
      });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      if (r.data.runId) {
        router.push(`/orgs/${slug}/projects/${projectSlug}/runs/${r.data.runId}`);
        return;
      }
      setTitle('');
      setDescription('');
      setPaths([]);
      setProfile('');
      setRunNow(false);
      setNotice(r.data.runError ?? 'Task queued. The next run will pick it up.');
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5" aria-label="New task">
      <div className="flex flex-col gap-[6px]">
        <label htmlFor={ids.title} className="text-[13.5px] font-medium text-ink">
          What should mergecrew work on?
        </label>
        <Input
          id={ids.title}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={TITLE_MAX}
          placeholder="e.g. Add a CSV export to the reports page"
          required
          disabled={pending}
        />
      </div>

      <div className="flex flex-col gap-[6px]">
        <label htmlFor={ids.desc} className="text-[13.5px] font-medium text-ink">
          Details <span className="font-normal text-muted">(optional)</span>
        </label>
        <p id={ids.descHelp} className="m-0 text-[12.5px] text-muted">
          What done looks like, constraints, links. Markdown is fine.
        </p>
        <textarea
          id={ids.desc}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={DESCRIPTION_MAX}
          rows={6}
          aria-describedby={ids.descHelp}
          disabled={pending}
          placeholder={'- One row per report, same columns as the table\n- Add a test for the empty report'}
          className="w-full resize-y border border-hair bg-paper-2 px-3 py-2 font-mono text-[13px] leading-[1.5] text-ink outline-none focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
        />
      </div>

      <div className="flex flex-col gap-[6px]" role="group" aria-labelledby={ids.ctx}>
        <div id={ids.ctx} className="text-[13.5px] font-medium text-ink">
          Context from the repo <span className="font-normal text-muted">(optional)</span>
        </div>
        {repoFullName ? (
          <>
            <p className="m-0 text-[12.5px] text-muted">
              Pick docs the agents should read before planning, like a mission doc or a spec folder.
            </p>
            <ContextPicker
              slug={slug}
              projectSlug={projectSlug}
              value={paths}
              onChange={setPaths}
              max={MAX_PATHS}
              disabled={pending}
            />
          </>
        ) : (
          <p className="m-0 text-[12.5px] text-muted">
            Connect a GitHub repository in project settings to pick files from it.
          </p>
        )}
      </div>

      {budgetProfiles.length > 0 && (
        <div className="flex flex-col gap-[6px]">
          <label htmlFor={ids.profile} className="text-[13.5px] font-medium text-ink">
            Budget profile <span className="font-normal text-muted">(optional)</span>
          </label>
          <p className="m-0 text-[12.5px] text-muted">
            Spending limits for this task&apos;s run, from your lifecycle&apos;s <code>budgetProfiles</code>.
          </p>
          <select
            id={ids.profile}
            value={profile}
            onChange={(e) => setProfile(e.target.value)}
            disabled={pending}
            className="h-[36px] w-full max-w-[320px] border border-hair bg-paper-2 px-3 text-[13.5px] text-ink outline-none focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
          >
            <option value="">
              {budgetProfiles.includes('default') ? 'Default profile' : 'No profile (agent budgets as configured)'}
            </option>
            {budgetProfiles
              .filter((p) => p !== 'default')
              .map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
          </select>
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor={ids.runNow} className="flex min-h-[32px] cursor-pointer items-center gap-2 text-[13.5px] text-ink">
          <input
            id={ids.runNow}
            type="checkbox"
            checked={runNow && canRunNow}
            onChange={(e) => setRunNow(e.target.checked)}
            disabled={pending || !canRunNow}
            className="h-[16px] w-[16px] accent-[var(--accent)]"
          />
          Start a run now
        </label>
        <p className="m-0 pl-6 text-[12.5px] text-muted">
          {canRunNow
            ? 'Otherwise the task waits for the next scheduled run. Runs take the oldest queued task first.'
            : (runNowBlockedReason ?? 'Runs are not available right now.') + ' The task will wait in the queue.'}
        </p>
      </div>

      {error && (
        <p role="alert" className="m-0 border border-energy bg-energy-soft p-3 text-[13px] text-energy-deep">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="m-0 border border-positive bg-positive-soft p-3 text-[13px] text-positive-deep">
          {notice}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="accent" disabled={pending}>
          {pending ? 'Queueing…' : runNow && canRunNow ? 'Queue and start run' : 'Queue task'}
        </Button>
        {paths.length > 0 && (
          <span className="text-[12.5px] text-muted">
            {paths.length} {paths.length === 1 ? 'path' : 'paths'} as context
          </span>
        )}
      </div>
    </form>
  );
}
