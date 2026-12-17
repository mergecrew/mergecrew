'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { Button, Card } from '@/components/ui';
import { FormError } from '@/components/form-error';
import type { SeedGoalFailure } from '@/app/orgs/[slug]/onboarding/actions';

/**
 * Seed-goal capture, shown as the final wizard card once the setup
 * steps complete (#493). The free-form text becomes a queued
 * `IntentInboxItem` that the planner picks up on the next run as
 * `seedGoal`. Without this the first run hits the empty-brief path
 * and the planner asks "what would you like me to do?" — which is the
 * complaint we're closing.
 *
 * "Save and run" fires both the intent POST and the manual run POST,
 * then the server action redirects to the run-detail page so the
 * operator watches the timeline stream as it boots. If the run can't
 * start, the reason shows inline; the saved task is kept, so "Try the
 * run again" doesn't queue it twice. "Skip" sends them
 * to the project page; without an intent the planner (#492) falls
 * into discovery mode and proposes three candidate directions
 * instead. `notes` (from `firstRunNotes`) say what the run will do
 * before it starts: the per-run cap, how many agents, the schedule.
 */
export function SeedGoalCard({
  orgSlug,
  projectSlug,
  action,
  notes = [],
  demoMode = false,
}: {
  orgSlug: string;
  projectSlug: string;
  action: (formData: FormData) => Promise<SeedGoalFailure>;
  notes?: string[];
  /** Agent steps return canned output: no pull request is opened. */
  demoMode?: boolean;
}) {
  const [goal, setGoal] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [intentId, setIntentId] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const canSubmit = intentId !== null || goal.trim().length > 0;

  return (
    <Card className="border-positive bg-positive-soft">
      <form
        action={(fd) => {
          setError(null);
          startTransition(async () => {
            // On success the action redirects; only failures come back.
            const r = await action(fd);
            if (r && !r.ok) {
              setError(r.error);
              if (r.intentId) setIntentId(r.intentId);
            }
          });
        }}
        className="space-y-3"
      >
        <input type="hidden" name="orgSlug" value={orgSlug} />
        <input type="hidden" name="projectSlug" value={projectSlug} />
        {intentId && <input type="hidden" name="intentId" value={intentId} />}
        <div className="space-y-1">
          <div className="font-medium">What should mergecrew work on first?</div>
          <p className="text-sm text-ink-2">
            Give the agents a concrete first task — one paragraph is enough.{' '}
            {demoMode
              ? 'In demo mode the run walks through the same steps with canned output.'
              : 'The agents scope it, implement it and test it, then open a pull request for your review.'}
          </p>
        </div>
        <label className="block">
          <span className="sr-only">First task description</span>
          <textarea
            name="goal"
            required
            rows={4}
            value={goal}
            readOnly={intentId !== null}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="e.g. add a /healthz endpoint and a smoke test that hits it"
            className="mt-1 w-full border border-hair bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
          />
          <span className="mt-1 block text-xs text-muted">
            Best results: ask for one small, scoped change rather than a
            quarter-long initiative. Examples: &ldquo;wire prettier into
            CI&rdquo;, &ldquo;convert any-types in src/api to specific
            types&rdquo;, &ldquo;add a 404 handler with a JSON
            body&rdquo;.
          </span>
        </label>
        {notes.length > 0 && (
          <ul className="m-0 list-disc space-y-1 pl-5 text-xs text-ink-2">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        <FormError message={error} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href={`/orgs/${orgSlug}/projects/${projectSlug}`}
            className="text-sm text-ink-2 underline underline-offset-[3px] hover:text-ink"
          >
            Skip — let the agents pick what to work on →
          </Link>
          <Button variant="primary" type="submit" disabled={pending || !canSubmit}>
            {pending ? 'Saving…' : intentId ? 'Try the run again' : 'Save and run'}
          </Button>
        </div>
      </form>
    </Card>
  );
}
