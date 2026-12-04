'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Card, LinkButton } from './ui';
import { setupCardDismissKey, wizardStepHref } from '@/lib/setup-nav';

interface SetupStep {
  key: string;
  label: string;
  status: 'complete' | 'pending';
  actionUrl: string;
}

/**
 * Single setup card on the Today page (#441) replacing the old pair
 * `WelcomeCard` + `OnboardingBanner` that competed for the same real
 * estate. Renders only while onboarding is incomplete; once every
 * step is checked off, the Today page becomes the Today page.
 *
 * Renders the per-step rows inline (#847) so operators can see which
 * steps remain. Every link goes to the setup wizard, opened on that
 * step (#879), rather than into the long settings pages.
 *
 * Dismissal is remembered per org in localStorage (#879): dismissing it
 * in one org doesn't hide it in another. While setup is incomplete the
 * sidebar keeps a "Setup" entry, so the wizard stays one click away.
 */
export function OrgSetupCard({
  orgSlug,
  steps,
  demoProjectSlug,
}: {
  orgSlug: string;
  steps: SetupStep[];
  /**
   * Slug of the seeded demo project for this org, if one exists.
   * Gates the "Or revisit the demo project →" secondary link so
   * self-hosters who opted out of demo seeding don't see a dead link.
   */
  demoProjectSlug?: string | null;
}) {
  const [state, setState] = useState<'visible' | 'dismissed'>('visible');
  const key = setupCardDismissKey(orgSlug);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(key)) setState('dismissed');
    } catch {
      // Restricted-context localStorage — leave visible.
    }
  }, [key]);

  const totalSteps = steps.length;
  const doneSteps = steps.filter((s) => s.status === 'complete').length;
  const pendingSteps = totalSteps - doneSteps;
  const nextPending = steps.find((s) => s.status === 'pending');

  if (state !== 'visible' || pendingSteps === 0) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(key, '1');
    } catch {
      // ignore
    }
    setState('dismissed');
  };

  return (
    <Card className="border-accent-soft bg-accent-tint">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex-1 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">Welcome to mergecrew</span>
            <span className="border border-accent-soft bg-paper px-2 py-0.5 font-mono text-xs text-accent-deep">
              {`${doneSteps} of ${totalSteps} done`}
            </span>
          </div>
          <p className="m-0 text-sm text-ink-2">
            mergecrew&apos;s agents work on your repo on a schedule and open pull requests for your
            review. Finish these steps to get your first run.
          </p>
          <ol className="m-0 list-none space-y-1.5 p-0 text-sm">
            {steps.map((step) => {
              const done = step.status === 'complete';
              return (
                <li key={step.key} className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                      done ? 'bg-positive text-paper' : 'border border-accent text-transparent'
                    }`}
                  >
                    {done ? '✓' : ''}
                  </span>
                  <span className={done ? 'text-ink-3 line-through' : 'text-ink'}>
                    <span className="sr-only">{done ? 'Done: ' : 'To do: '}</span>
                    {step.label}
                  </span>
                  {!done && (
                    <Link
                      href={wizardStepHref(orgSlug, step.key)}
                      className="ml-auto text-xs font-medium text-accent-deep underline-offset-2 hover:underline"
                    >
                      Set up →
                    </Link>
                  )}
                </li>
              );
            })}
          </ol>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <LinkButton href={`/orgs/${orgSlug}/onboarding`} variant="accent" size="sm">
              {nextPending ? `Continue setup → ${nextPending.label}` : 'Continue setup →'}
            </LinkButton>
            {demoProjectSlug && (
              <Link
                href={`/orgs/${orgSlug}/projects/${demoProjectSlug}`}
                className="text-sm font-medium text-accent-deep underline-offset-2 hover:underline"
              >
                Or revisit the demo project →
              </Link>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={dismiss}
          className="self-start border border-hair bg-paper px-2 py-1 text-xs text-ink-2 hover:bg-paper-2"
          aria-label="Dismiss setup card"
        >
          Dismiss
        </button>
      </div>
    </Card>
  );
}
