// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentActivityPanel, type ActivityTarget } from '../src/components/agent-activity-panel';
import type { ActivityToolCall, StepActivity } from '../src/lib/agent-activity';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has <dialog> but not its modal methods.
  const proto = HTMLDialogElement.prototype as unknown as {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function call(sequence: number, overrides: Partial<ActivityToolCall> = {}): ActivityToolCall {
  return {
    id: `tc-${sequence}`,
    sequence,
    name: 'repo.read_file',
    input: { path: `src/f${sequence}.ts` },
    inputTruncated: false,
    output: { brief: `read src/f${sequence}.ts`, content: 'line 1\nline 2' },
    outputTruncated: false,
    isError: false,
    sideEffectClass: 'read',
    startedAt: '2026-01-01T10:00:00.000Z',
    finishedAt: '2026-01-01T10:00:00.400Z',
    durationMs: 400,
    ...overrides,
  };
}

function activity(overrides: Partial<StepActivity> = {}): StepActivity {
  return {
    step: {
      id: 's1',
      runId: 'r1',
      kind: 'Coder',
      agentRef: 'coder',
      status: 'running',
      live: true,
      startedAt: '2026-01-01T10:00:00.000Z',
      finishedAt: null,
      failureReason: null,
      usd: 0.1,
      modelCalls: 2,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    toolCalls: [],
    lastSequence: 0,
    hasMore: false,
    output: null,
    outputTruncated: false,
    transcript: 'pending',
    messages: [],
    messagesOmitted: 0,
    ...overrides,
  };
}

function mockFetch(responses: StepActivity[]) {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (url: string) => {
    urls.push(url);
    const body = responses.length > 1 ? responses.shift()! : responses[0]!;
    return { ok: true, status: 200, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return urls;
}

const TARGET: ActivityTarget = { runId: 'r1', stepId: 's1', label: 'Coder' };

async function render(target: ActivityTarget | null, onClose = vi.fn()) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <AgentActivityPanel orgSlug="acme" projectSlug="web" target={target} onClose={onClose} />,
    );
  });
  // Let the first fetch settle.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  return onClose;
}

describe('AgentActivityPanel', () => {
  it('loads the step and lists its tool calls with a one-line summary', async () => {
    const urls = mockFetch([activity({ toolCalls: [call(1), call(2)], lastSequence: 2 })]);
    await render(TARGET);
    const dlg = host!.querySelector('dialog')!;
    expect(dlg.hasAttribute('open')).toBe(true);
    expect(urls[0]).toBe('/api/v1/orgs/acme/projects/web/runs/r1/steps/s1/activity');
    expect(dlg.textContent).toContain('Working');
    expect(dlg.textContent).toContain('Tool calls (2)');
    const rows = dlg.querySelectorAll('button[aria-expanded]');
    expect(rows).toHaveLength(2);
    // Newest first.
    expect(rows[0]!.textContent).toContain('repo.read_file');
    expect(rows[0]!.textContent).toContain('src/f2.ts');
    expect(rows[1]!.textContent).toContain('src/f1.ts');
    expect(rows[0]!.textContent).toContain('400ms');
  });

  it('expands a tool call to its input and output', async () => {
    mockFetch([activity({ toolCalls: [call(1)], lastSequence: 1 })]);
    await render(TARGET);
    const row = host!.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(row.getAttribute('aria-expanded')).toBe('false');
    await act(async () => row.click());
    expect(row.getAttribute('aria-expanded')).toBe('true');
    const detail = host!.querySelector(`#${CSS.escape(row.getAttribute('aria-controls')!)}`)!;
    expect(detail.textContent).toContain('"path": "src/f1.ts"');
    // Multi-line output strings get their own block, newlines intact.
    expect(detail.textContent).toContain('line 1\nline 2');
  });

  it('polls for newer tool calls while the step runs, then stops', async () => {
    const urls = mockFetch([
      activity({ toolCalls: [call(1)], lastSequence: 1 }),
      activity({ toolCalls: [call(2)], lastSequence: 2 }),
      activity({
        step: {
          ...activity().step,
          status: 'done',
          live: false,
          finishedAt: '2026-01-01T10:01:00.000Z',
        },
        toolCalls: [],
        lastSequence: 2,
        transcript: 'available',
        messages: [{ text: 'All done, tests pass.', truncated: false }],
        output: 'Changed the total.',
      }),
    ]);
    await render(TARGET);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(urls[1]).toContain('afterSequence=1');
    expect(host!.querySelectorAll('button[aria-expanded]')).toHaveLength(2);
    // Newest first: the call that just arrived is at the top.
    const rows = [...host!.querySelectorAll('button[aria-expanded]')].map(
      (b) => b.textContent ?? '',
    );
    expect(rows[0]).toContain('f2.ts');
    expect(rows[1]).toContain('f1.ts');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(urls[2]).toContain('afterSequence=2');
    const text = host!.querySelector('dialog')!.textContent!;
    expect(text).toContain('Finished');
    expect(text).toContain('All done, tests pass.');
    expect(text).toContain('Final output');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(urls).toHaveLength(3);
  });

  it('shows a reviewer verdict and its requested changes', async () => {
    mockFetch([
      activity({
        step: { ...activity().step, kind: 'Reviewer', status: 'done', live: false },
        transcript: 'missing',
        output: {
          verdict: 'request_changes',
          reasoning: 'Needs a test.',
          requestedChanges: ['Add a unit test'],
        },
      }),
    ]);
    await render({ ...TARGET, label: 'Reviewer' });
    const text = host!.querySelector('dialog')!.textContent!;
    expect(text).toContain('Asked for changes');
    expect(text).toContain('Add a unit test');
    expect(text).toContain('No messages were saved');
  });

  it('closes from the close button and reports it', async () => {
    mockFetch([activity()]);
    const onClose = await render(TARGET);
    const close = host!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says so when the step is not found', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response),
    );
    await render(TARGET);
    expect(host!.querySelector('dialog')!.textContent).toContain('couldn’t be found');
  });

  it('stays closed without a target', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await render(null);
    expect(host!.querySelector('dialog')!.hasAttribute('open')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
