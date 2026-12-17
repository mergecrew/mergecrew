'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { clsx } from 'clsx';
import {
  Bot,
  ChevronRight,
  CircleCheck,
  CircleX,
  Cog,
  FilePen,
  FileText,
  FolderTree,
  GitCommitHorizontal,
  Globe,
  Link2,
  Search,
  CircleDot,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  activityUrl,
  editAsDiff,
  ioSections,
  mergeActivity,
  shortDuration,
  stepOutputView,
  tokens,
  toolKind,
  toolSummary,
  verdictLabel,
  type ActivityToolCall,
  type IoSection,
  type StepActivity,
} from '../lib/agent-activity';
import type { ActivityKind } from '../lib/run-story/skills';
import { duration, usd } from '../lib/live/format';
import { MarkdownView } from './markdown-view';
import { UnifiedDiffText } from './unified-diff';

/** Which step the panel shows. `label` is the agent's name as the page shows it. */
export interface ActivityTarget {
  runId: string;
  stepId: string;
  label: string;
}

/** How often the panel asks for new tool calls while the step runs. */
const POLL_MS = 3_000;
/** Pages of tool calls fetched back to back on one load (100 each). */
const MAX_PAGES = 50;

type LoadError = 'not_found' | 'forbidden' | 'failed';

/**
 * Load one step's activity, then, while the step runs, poll every few
 * seconds for tool calls newer than the last one seen (paused while the
 * tab is hidden). The final poll after the step ends brings its output
 * and messages.
 */
function useStepActivity(orgSlug: string, projectSlug: string, target: ActivityTarget | null) {
  // Tagged with the step it belongs to, so switching steps never shows
  // the previous step's data (and nothing has to be reset in an effect).
  const [state, setState] = useState<{
    key: string;
    data: StepActivity | null;
    error: LoadError | null;
  } | null>(null);
  const runId = target?.runId ?? null;
  const stepId = target?.stepId ?? null;
  const key = runId && stepId ? `${runId}/${stepId}` : null;

  useEffect(() => {
    if (!runId || !stepId || !key) return;
    const setData = (data: StepActivity) =>
      setState((s) => ({ key, data, error: s?.key === key ? s.error : null }));
    const setError = (error: LoadError | null) =>
      setState((s) => ({ key, data: s?.key === key ? s.data : null, error }));
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let current: StepActivity | null = null;

    const load = async () => {
      let after = current ? current.lastSequence : undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetch(activityUrl(orgSlug, projectSlug, runId, stepId, after), {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (res.status === 404) throw new Error('not_found');
        if (res.status === 401 || res.status === 403) throw new Error('forbidden');
        if (!res.ok) throw new Error('failed');
        const next = (await res.json()) as StepActivity;
        if (cancelled) return;
        current = mergeActivity(current, next);
        setData(current);
        if (!next.hasMore) return;
        after = next.lastSequence;
      }
    };

    const tick = async () => {
      if (document.visibilityState === 'visible' || !current) {
        try {
          await load();
          if (!cancelled) setError(null);
        } catch (e) {
          if (cancelled) return;
          const code = (e as Error).message;
          const err: LoadError = code === 'not_found' || code === 'forbidden' ? code : 'failed';
          setError(err);
          if (err !== 'failed') return;
        }
      }
      if (cancelled) return;
      if (!current || current.step.live) timer = setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [orgSlug, projectSlug, runId, stepId, key]);

  const mine = state && state.key === key ? state : null;
  return { data: mine?.data ?? null, error: mine?.error ?? null };
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/**
 * What one agent is doing or did: its tool calls (each expandable to the
 * full input and output), its messages and its final output. A drawer on
 * the right on wide screens, a full-screen sheet on phones. Built on a
 * modal `<dialog>`: focus stays inside, Escape closes it, and focus goes
 * back to whatever opened it.
 */
export function AgentActivityPanel({
  orgSlug,
  projectSlug,
  target,
  onClose,
}: {
  orgSlug: string;
  projectSlug: string;
  target: ActivityTarget | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const { data, error } = useStepActivity(orgSlug, projectSlug, target);
  const open = target !== null;

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      // An HTML button or an SVG node with tabindex (the Live graph).
      const active = document.activeElement;
      opener.current = active && 'focus' in active ? (active as HTMLElement) : null;
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  // Escape, the close button and a backdrop click all end in `close`.
  const handleClose = () => {
    const back = opener.current;
    opener.current = null;
    onClose();
    if (back && typeof back.focus === 'function' && back.isConnected) {
      requestAnimationFrame(() => back.focus());
    }
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={handleClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) ref.current?.close();
      }}
      className={clsx(
        'fixed inset-y-0 left-auto right-0 m-0 h-dvh max-h-none w-full max-w-none border-0 bg-paper p-0 text-ink',
        'backdrop:bg-black/40 sm:w-[min(680px,92vw)] sm:border-l sm:border-hair',
      )}
    >
      {target && (
        <div className="flex h-full flex-col">
          <PanelHeader
            titleId={titleId}
            target={target}
            data={data}
            onClose={() => ref.current?.close()}
          />
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-4 sm:px-5">
            <PanelBody data={data} error={error} />
          </div>
        </div>
      )}
    </dialog>
  );
}

/* ─────────────── header ─────────────── */

function statusWord(status: string): string {
  switch (status) {
    case 'done':
      return 'Finished';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'pending':
      return 'Waiting to start';
    case 'paused_gate':
      return 'Waiting for approval';
    case 'paused_rate_limit':
      return 'Paused (rate limit)';
    default:
      return status.replace(/_/g, ' ');
  }
}

function PanelHeader({
  titleId,
  target,
  data,
  onClose,
}: {
  titleId: string;
  target: ActivityTarget;
  data: StepActivity | null;
  onClose: () => void;
}) {
  const step = data?.step;
  const live = step?.live ?? false;
  const now = useNow(live);
  const started = step?.startedAt ? new Date(step.startedAt).getTime() : null;
  const ended = step?.finishedAt ? new Date(step.finishedAt).getTime() : null;
  const took = started !== null ? duration((ended ?? now) - started) : null;
  return (
    <header className="shrink-0 border-b border-hair bg-paper px-4 py-3 sm:px-5">
      <div className="flex items-start gap-3">
        <span
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center border border-hair bg-bg-2 text-ink-2"
          aria-hidden
        >
          <Bot className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2
            id={titleId}
            className="m-0 wrap-break-word text-[16px] font-semibold tracking-[-0.01em]"
          >
            {target.label}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11.5px] text-muted">
            {!step ? (
              <span>Loading…</span>
            ) : live ? (
              <span className="inline-flex items-center gap-2 bg-accent-soft px-[8px] py-[2px] uppercase tracking-[0.06em] text-accent-deep">
                <span
                  className="h-[7px] w-[7px] rounded-full bg-positive animate-live-pulse"
                  aria-hidden
                />
                {step.status === 'running' ? 'Working' : statusWord(step.status)}
              </span>
            ) : (
              <span
                className={clsx(
                  'px-[8px] py-[2px] uppercase tracking-[0.06em]',
                  step.status === 'done' && 'bg-positive-soft text-positive-deep',
                  (step.status === 'failed' || step.status === 'cancelled') &&
                    'bg-energy-soft text-energy-deep',
                  step.status !== 'done' &&
                    step.status !== 'failed' &&
                    step.status !== 'cancelled' &&
                    'border border-hair text-ink-2',
                )}
              >
                {statusWord(step.status)}
              </span>
            )}
            {took && <span title={live ? 'Working for' : 'Took'}>{took}</span>}
            {step && <span title="Spent on model calls">{usd(step.usd)}</span>}
            {step && step.modelCalls > 0 && (
              <span
                title={`${step.inputTokens + step.cacheReadTokens + step.cacheWriteTokens} input tokens (${step.cacheReadTokens} from cache), ${step.outputTokens} output tokens`}
              >
                {tokens(step.inputTokens + step.cacheReadTokens + step.cacheWriteTokens)} in ·{' '}
                {tokens(step.outputTokens)} out
              </span>
            )}
            {step && (
              <span>
                {step.modelCalls} model {step.modelCalls === 1 ? 'call' : 'calls'}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="-mr-1 -mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center text-muted hover:bg-bg-2 hover:text-ink focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-accent"
          aria-label="Close"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </header>
  );
}

/* ─────────────── body ─────────────── */

function PanelBody({ data, error }: { data: StepActivity | null; error: LoadError | null }) {
  if (!data) {
    if (error === 'not_found')
      return <Note>This step couldn’t be found. It may belong to a run you can’t see.</Note>;
    if (error === 'forbidden') return <Note>You don’t have access to this step.</Note>;
    if (error === 'failed') return <Note>Couldn’t load the activity. Retrying…</Note>;
    return <Note>Loading the activity…</Note>;
  }
  const { step } = data;
  return (
    <div className="space-y-6">
      {error === 'failed' && <Note>Lost touch with the server. Retrying…</Note>}
      {step.failureReason && (
        <p className="border border-energy bg-energy-soft px-3 py-2 text-[13px] text-energy-deep">
          <span className="font-medium">Failed:</span> {step.failureReason.replace(/_/g, ' ')}
        </p>
      )}

      <Section title={`Tool calls (${data.toolCalls.length}${data.hasMore ? '+' : ''})`}>
        {data.toolCalls.length === 0 ? (
          <p className="m-0 text-[13.5px] text-muted">
            {step.live
              ? 'No tool calls yet. The agent is thinking…'
              : 'This agent made no tool calls.'}
          </p>
        ) : (
          <>
            {step.live && (
              <p
                className="m-0 mb-2 flex items-center gap-2 font-mono text-[11.5px] text-muted"
                aria-live="polite"
              >
                <span
                  className="h-[6px] w-[6px] rounded-full bg-accent animate-pulse"
                  aria-hidden
                />
                Watching for new tool calls…
              </p>
            )}
            {/* Newest first: new calls appear at the top while the agent works. */}
            <ol className="m-0 list-none divide-y divide-hair-2 border border-hair-2 p-0">
              {[...data.toolCalls].reverse().map((c) => (
                <li key={c.sequence}>
                  <ToolCallRow call={c} />
                </li>
              ))}
            </ol>
          </>
        )}
      </Section>

      <Section title="What it said">
        <Messages data={data} />
      </Section>

      <FinalOutput data={data} />
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="m-0 mb-2 font-mono text-[10.5px] uppercase tracking-widest text-muted">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[13.5px] text-ink-2">{children}</p>;
}

const KIND_ICONS: Record<ActivityKind, LucideIcon> = {
  read: FileText,
  search: Search,
  list: FolderTree,
  edit: FilePen,
  commit: GitCommitHorizontal,
  'web-search': Globe,
  'web-fetch': Link2,
  tracker: CircleDot,
  build: Wrench,
  other: Cog,
};

function ToolCallRow({ call }: { call: ActivityToolCall }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const Icon = KIND_ICONS[toolKind(call.name)];
  const summary = toolSummary(call);
  const took = shortDuration(call.durationMs);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-start gap-2 bg-transparent px-3 py-2 text-left hover:bg-bg-2 focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <ChevronRight
          className={clsx(
            'mt-[3px] h-3.5 w-3.5 shrink-0 text-muted transition-transform',
            open && 'rotate-90',
          )}
          aria-hidden
        />
        <Icon className="mt-[3px] h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 truncate font-mono text-[12.5px] text-ink">{call.name}</span>
            <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted">
              {took && <span className="tabular-nums">{took}</span>}
              {call.isError ? (
                <span className="inline-flex items-center gap-1 text-energy-deep">
                  <CircleX className="h-3.5 w-3.5" aria-hidden />
                  error
                </span>
              ) : (
                <CircleCheck className="h-3.5 w-3.5 text-positive" aria-label="ok" />
              )}
            </span>
          </span>
          {summary && (
            <span
              className="mt-[2px] block truncate font-mono text-[11.5px] text-ink-2"
              title={summary}
            >
              {summary}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div id={detailId} className="space-y-3 border-t border-hair-2 bg-bg px-3 py-3">
          <ToolIo call={call} />
        </div>
      )}
    </div>
  );
}

function ToolIo({ call }: { call: ActivityToolCall }) {
  const editDiff = editAsDiff(call);
  const input =
    editDiff && call.input && typeof call.input === 'object'
      ? Object.fromEntries(
          Object.entries(call.input as Record<string, unknown>).filter(
            ([k]) => k !== 'old_string' && k !== 'new_string',
          ),
        )
      : call.input;
  const inputSections = ioSections(input);
  const outputSections = ioSections(call.output);
  return (
    <>
      {editDiff && (
        <IoGroup title="Change" sections={[{ kind: 'diff', label: null, text: editDiff }]} />
      )}
      <IoGroup
        title="Input"
        sections={inputSections}
        truncated={call.inputTruncated}
        empty="No input."
      />
      <IoGroup
        title={call.isError ? 'Output (error)' : 'Output'}
        sections={outputSections}
        truncated={call.outputTruncated}
        empty={call.finishedAt ? 'No output.' : 'Still running.'}
      />
      <p className="font-mono text-[10.5px] text-muted">
        #{call.sequence} · {call.sideEffectClass} · started{' '}
        {new Date(call.startedAt).toLocaleTimeString()}
      </p>
    </>
  );
}

function IoGroup({
  title,
  sections,
  truncated = false,
  empty,
}: {
  title: string;
  sections: IoSection[];
  truncated?: boolean;
  empty?: string;
}) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-baseline gap-2 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted">
        {title}
        {truncated && (
          <span className="normal-case tracking-normal text-energy-deep">
            cut to fit; the full value is longer
          </span>
        )}
      </div>
      {sections.length === 0 ? (
        <p className="m-0 text-[12.5px] text-muted">{empty}</p>
      ) : (
        <div className="space-y-2">
          {sections.map((s, i) => (
            <div key={i} className="min-w-0">
              {s.label && (
                <div className="mb-0.5 font-mono text-[10.5px] text-muted">{s.label}</div>
              )}
              {s.kind === 'diff' ? (
                <UnifiedDiffText text={s.text} className="max-h-80 border border-hair-2" />
              ) : (
                <pre className="m-0 max-h-80 overflow-auto whitespace-pre border border-hair-2 bg-paper-2 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-ink">
                  {s.text}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Messages({ data }: { data: StepActivity }) {
  switch (data.transcript) {
    case 'pending':
      return (
        <p className="m-0 text-[13.5px] text-muted">
          The agent’s messages show up here when it finishes. Its tool calls above update as it
          works.
        </p>
      );
    case 'missing':
      return <p className="m-0 text-[13.5px] text-muted">No messages were saved for this step.</p>;
    case 'unavailable':
      return (
        <p className="m-0 text-[13.5px] text-muted">
          The messages were saved, but this server can’t read them back.
        </p>
      );
  }
  if (data.messages.length === 0) {
    return (
      <p className="m-0 text-[13.5px] text-muted">
        The agent didn’t write any text, only tool calls.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      {data.messagesOmitted > 0 && (
        <p className="font-mono text-[11px] text-muted">
          {data.messagesOmitted} earlier {data.messagesOmitted === 1 ? 'message' : 'messages'} not
          shown.
        </p>
      )}
      <ol className="list-none space-y-2 p-0">
        {data.messages.map((m, i) => (
          <li
            key={i}
            className="min-w-0 border border-hair-2 bg-paper px-3 py-2 text-[13.5px] text-ink"
          >
            <p className="m-0 whitespace-pre-wrap wrap-break-word">{m.text}</p>
            {m.truncated && (
              <p className="m-0 mt-1 font-mono text-[11px] text-muted">Message cut to fit.</p>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function FinalOutput({ data }: { data: StepActivity }) {
  const view = stepOutputView(data.output);
  if (!view) {
    if (data.step.live) return null;
    return (
      <Section title="Final output">
        <p className="m-0 text-[13.5px] text-muted">No output was recorded for this step.</p>
      </Section>
    );
  }
  const cut = data.outputTruncated && (
    <p className="m-0 mt-1 font-mono text-[11px] text-energy-deep">
      Output cut to fit; the full value is longer.
    </p>
  );
  switch (view.type) {
    case 'markdown':
      return (
        <Section title={`Final output · ${view.title}`}>
          <MarkdownView text={view.markdown} bodyClassName="max-h-128" />
          {view.rest && (
            <pre className="m-0 mt-2 max-h-60 overflow-auto whitespace-pre border border-hair-2 bg-paper-2 px-2 py-1.5 font-mono text-[11px] text-ink">
              {view.rest}
            </pre>
          )}
          {cut}
        </Section>
      );
    case 'review': {
      const v = verdictLabel(view.verdict);
      return (
        <Section title="Final output · Review">
          <p className="m-0 mb-2">
            <span
              className={clsx(
                'inline-flex px-[8px] py-[2px] font-mono text-[10.5px] uppercase tracking-[0.06em]',
                v.tone === 'positive' && 'bg-positive-soft text-positive-deep',
                v.tone === 'negative' && 'bg-energy-soft text-energy-deep',
                v.tone === 'neutral' && 'border border-hair text-ink-2',
              )}
            >
              {v.label}
            </span>
          </p>
          {view.reasoning && <MarkdownView text={view.reasoning} bodyClassName="max-h-96" />}
          {view.requestedChanges.length > 0 && (
            <div className="mt-3">
              <h4 className="m-0 mb-1 text-[13px] font-semibold">Requested changes</h4>
              <ol className="m-0 list-decimal space-y-1 pl-5 text-[13.5px] text-ink">
                {view.requestedChanges.map((c, i) => (
                  <li key={i} className="wrap-break-word">
                    <span className="whitespace-pre-wrap">{c}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          {cut}
        </Section>
      );
    }
    case 'text':
      return (
        <Section title="Final output">
          <MarkdownView text={view.text} bodyClassName="max-h-128" />
          {cut}
        </Section>
      );
    case 'json':
      return (
        <Section title="Final output">
          <pre className="m-0 max-h-96 overflow-auto whitespace-pre border border-hair-2 bg-paper-2 px-2 py-1.5 font-mono text-[11px] text-ink">
            {view.text}
          </pre>
          {cut}
        </Section>
      );
  }
}

/**
 * A button that opens the panel for one step, for pages that are
 * otherwise server-rendered (the run page's Story cards).
 */
export function StepActivityButton({
  orgSlug,
  projectSlug,
  runId,
  stepId,
  label,
  live = false,
  className,
}: {
  orgSlug: string;
  projectSlug: string;
  runId: string;
  stepId: string;
  label: string;
  live?: boolean;
  className?: string;
}) {
  const [target, setTarget] = useState<ActivityTarget | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={() => setTarget({ runId, stepId, label })}
        aria-haspopup="dialog"
        className={clsx(
          'inline-flex items-center gap-1.5 border border-hair bg-paper px-[8px] py-[4px] font-mono text-[11.5px] text-accent hover:border-accent focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-accent',
          className,
        )}
      >
        {live && (
          <span
            className="h-[6px] w-[6px] rounded-full bg-positive animate-live-pulse"
            aria-hidden
          />
        )}
        {live ? 'Watch live' : 'See activity'}
        <span className="sr-only">: every tool call and message from {label}</span>
      </button>
      <AgentActivityPanel
        orgSlug={orgSlug}
        projectSlug={projectSlug}
        target={target}
        onClose={() => setTarget(null)}
      />
    </>
  );
}
