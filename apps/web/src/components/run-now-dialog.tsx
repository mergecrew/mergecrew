'use client';

import { useId, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui';
import {
  EMPTY_RUN_NOW_FORM,
  runNowBody,
  runNowEstimate,
  runNowEstimateText,
  runNowFormError,
  type RunNowForm,
  type RunNowOptions,
} from '@/lib/run-now';
import { loadRunNowOptionsAction, startRunsAction } from './run-now-actions';

/**
 * "Run now" with options: which queued tasks (the next N, or picked
 * ones; one run per task, one after another), a one-off instruction, a
 * budget profile, a hard USD cap per run, and plan-only. Shows the spend
 * bound before starting; a paused org or project (or missing setup)
 * blocks it with the reason. Opens the first run when started.
 */
export function RunNowDialog({
  slug,
  projectSlug,
  label = 'Run with options…',
  variant = 'ghost',
  size = 'md',
}: {
  slug: string;
  projectSlug: string;
  label?: string;
  variant?: 'ghost' | 'accent';
  size?: 'sm' | 'md';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const router = useRouter();
  const ids = {
    title: useId(),
    next: useId(),
    instruction: useId(),
    instructionHelp: useId(),
    profile: useId(),
    cap: useId(),
    capHelp: useId(),
    planOnly: useId(),
    estimate: useId(),
  };
  const [options, setOptions] = useState<RunNowOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<RunNowForm>(EMPTY_RUN_NOW_FORM);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  const [starting, startStarting] = useTransition();

  const set = (patch: Partial<RunNowForm>) => {
    setSubmitError(null);
    setForm((f) => ({ ...f, ...patch }));
  };

  function open() {
    setForm(EMPTY_RUN_NOW_FORM);
    setSubmitError(null);
    setLoadError(null);
    ref.current?.showModal();
    startLoading(async () => {
      const r = await loadRunNowOptionsAction(slug, projectSlug);
      if (r.ok) setOptions(r.data);
      else setLoadError(r.error);
    });
  }

  function close() {
    ref.current?.close();
  }

  const formError = options ? runNowFormError(form, options) : null;
  const estimate = options ? runNowEstimate(form, options) : null;
  // The lifecycle's `default` profile caps untagged tasks' runs.
  const defaultRunUsd = options?.budgetProfiles.find((p) => p.name === 'default')?.runUsd ?? null;
  const queued = options?.queued ?? [];
  const maxRuns = options?.limits.maxRuns ?? 5;

  function start() {
    if (!options || formError) return;
    startStarting(async () => {
      const r = await startRunsAction(slug, projectSlug, runNowBody(form));
      if (!r.ok) {
        setSubmitError(r.error);
        return;
      }
      close();
      router.push(`/orgs/${slug}/projects/${projectSlug}/runs/${r.data.runId}`);
    });
  }

  return (
    <>
      <Button type="button" variant={variant} size={size} onClick={open}>
        {label}
      </Button>
      <dialog
        ref={ref}
        aria-labelledby={ids.title}
        className="w-[min(640px,calc(100vw-32px))] border border-hair bg-paper p-0 text-ink backdrop:bg-black/40"
      >
        <form
          method="dialog"
          className="flex max-h-[85vh] flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            start();
          }}
        >
          <div className="flex items-baseline justify-between border-b border-hair px-5 py-4">
            <h2 id={ids.title} className="m-0 text-[16px] font-medium">
              Run now
            </h2>
            <button type="button" onClick={close} className="text-[12.5px] text-muted hover:text-ink">
              Close
            </button>
          </div>

          <div className="flex flex-col gap-5 overflow-y-auto px-5 py-4 text-[13px]">
            {loading && !options && <p className="m-0 text-muted">Loading…</p>}
            {loadError && (
              <p className="m-0 text-energy-deep" role="alert">
                {loadError}
              </p>
            )}
            {options?.blockedReason && (
              <p className="m-0 border border-energy bg-energy-soft p-3 text-energy-deep" role="alert">
                Runs can’t start right now: {options.blockedReason}.
              </p>
            )}

            {options && (
              <>
                <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                  <legend className="mb-2 font-mono text-[11px] uppercase tracking-widest text-muted">
                    Tasks
                  </legend>
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="mode"
                      checked={form.mode === 'next'}
                      onChange={() => set({ mode: 'next' })}
                    />
                    <span>Next</span>
                    <input
                      id={ids.next}
                      type="number"
                      min={1}
                      max={maxRuns}
                      value={form.next}
                      aria-label="Number of queued tasks"
                      onChange={(e) => set({ mode: 'next', next: Number(e.target.value) || 1 })}
                      className="h-[28px] w-[56px] border border-hair bg-paper-2 px-2 text-[13px]"
                    />
                    <span>queued {form.next === 1 ? 'task' : 'tasks'}</span>
                    <span className="text-muted">({queued.length} queued)</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="mode"
                      checked={form.mode === 'pick'}
                      disabled={queued.length === 0}
                      onChange={() => set({ mode: 'pick' })}
                    />
                    <span>Pick tasks</span>
                  </label>
                  {form.mode === 'pick' && (
                    <ul className="m-0 ml-6 flex max-h-[180px] list-none flex-col gap-1 overflow-y-auto p-0">
                      {queued.map((q) => {
                        const checked = form.picked.includes(q.id);
                        return (
                          <li key={q.id}>
                            <label className="flex items-start gap-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!checked && form.picked.length >= maxRuns}
                                onChange={() =>
                                  set({
                                    picked: checked ? form.picked.filter((id) => id !== q.id) : [...form.picked, q.id],
                                  })
                                }
                              />
                              <span className="min-w-0 wrap-break-word">
                                {q.title || <span className="text-muted">(no title)</span>}
                                {q.budgetTag && <span className="ml-1 font-mono text-[11.5px] text-muted">[{q.budgetTag}]</span>}
                              </span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <p className="m-0 text-[12px] text-muted">
                    Each task gets its own run; runs go one after another, at most {maxRuns} per start.
                    {queued.length === 0 && ' Nothing is queued: the instruction below becomes the run’s task.'}
                  </p>
                </fieldset>

                <div className="flex flex-col gap-1">
                  <label
                    htmlFor={ids.instruction}
                    className="font-mono text-[11px] uppercase tracking-widest text-muted"
                  >
                    Instruction (optional)
                  </label>
                  <textarea
                    id={ids.instruction}
                    aria-describedby={ids.instructionHelp}
                    rows={3}
                    maxLength={options.limits.instructionMax}
                    value={form.instruction}
                    onChange={(e) => set({ instruction: e.target.value })}
                    placeholder="e.g. Keep the change under 100 lines and don't touch the API."
                    className="w-full border border-hair bg-paper-2 px-3 py-2 text-[13px]"
                  />
                  <p id={ids.instructionHelp} className="m-0 text-[12px] text-muted">
                    For these runs only: the agents get it next to the task, and the task itself is not changed.
                  </p>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={ids.profile}
                      className="font-mono text-[11px] uppercase tracking-widest text-muted"
                    >
                      Budget profile
                    </label>
                    <select
                      id={ids.profile}
                      value={form.budgetProfile}
                      onChange={(e) => set({ budgetProfile: e.target.value })}
                      className="h-[32px] border border-hair bg-paper-2 px-2 text-[13px]"
                    >
                      <option value="">
                        Task’s own (its [tag], else default)
                        {defaultRunUsd !== null ? ` · default run cap $${defaultRunUsd.toFixed(2)}` : ''}
                      </option>
                      {options.budgetProfiles.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name}
                          {p.runUsd !== null ? ` (run cap $${p.runUsd.toFixed(2)})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={ids.cap}
                      className="font-mono text-[11px] uppercase tracking-widest text-muted"
                    >
                      Hard cap per run (USD)
                    </label>
                    <input
                      id={ids.cap}
                      inputMode="decimal"
                      aria-describedby={ids.capHelp}
                      value={form.usdCap}
                      onChange={(e) => set({ usdCap: e.target.value })}
                      placeholder="e.g. 2.00"
                      className="h-[32px] border border-hair bg-paper-2 px-2 text-[13px]"
                    />
                    <p id={ids.capHelp} className="m-0 text-[12px] text-muted">
                      The run stops and fails with “budget cap reached” when it gets there.
                    </p>
                  </div>
                </div>

                <label className="flex items-start gap-2">
                  <input
                    id={ids.planOnly}
                    type="checkbox"
                    checked={form.planOnly}
                    disabled={!options.planOnly.supported}
                    onChange={(e) => set({ planOnly: e.target.checked })}
                  />
                  <span>
                    Plan only
                    <span className="block text-[12px] text-muted">
                      {options.planOnly.supported
                        ? `Stop after the ${options.planOnly.agentKind} writes the plan, so you can review it cheaply. The task goes back to the queue.`
                        : 'Needs a Planner or PM agent, and this project’s runs have neither.'}
                    </span>
                  </span>
                </label>
              </>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-hair px-5 py-4">
            {estimate && (
              <p id={ids.estimate} className="m-0 text-[12.5px] text-ink-2" aria-live="polite">
                {runNowEstimateText(estimate, form.planOnly)}
              </p>
            )}
            {(submitError || (formError && !options?.blockedReason)) && (
              <p className="m-0 text-[12.5px] text-energy-deep" role="alert">
                {submitError ?? formError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={close} disabled={starting}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="accent"
                size="sm"
                disabled={!options || !!formError || starting}
                aria-describedby={estimate ? ids.estimate : undefined}
              >
                {starting ? 'Starting…' : estimate && estimate.runs > 1 ? `Start ${estimate.runs} runs` : 'Start run'}
              </Button>
            </div>
          </div>
        </form>
      </dialog>
    </>
  );
}
