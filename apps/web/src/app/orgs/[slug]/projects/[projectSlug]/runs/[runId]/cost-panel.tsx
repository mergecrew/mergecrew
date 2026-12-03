import { Card } from '@/components/ui';
import { formatShare, formatTokens, inputSegments, type RunCostMetrics } from '@/lib/run-cost';
import { plural, usd } from '@/lib/run-story';

const SEGMENT_CLASS: Record<'uncached' | 'cacheWrite' | 'cacheRead', string> = {
  cacheRead: 'bg-positive',
  cacheWrite: 'bg-accent',
  uncached: 'bg-hair-strong',
};

function agentLabel(agent: string): string {
  const words = agent.replace(/[_-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : agent;
}

/**
 * The run's cost and prompt-cache numbers (Story tab): total, LLM calls,
 * how much input came from the cache, web searches, cost per merged PR,
 * and cost per agent. All from the run's recorded model calls, the same
 * rows as the cost on the runs list.
 */
export function CostPanel({ metrics: m }: { metrics: RunCostMetrics }) {
  const segments = inputSegments(m);
  const agents = m.agents.filter((a) => a.totalUsd > 0 || a.calls > 0);
  const max = Math.max(...agents.map((a) => a.totalUsd), 0);
  return (
    <section aria-labelledby="story-cost">
      <h2 id="story-cost" className="mb-3 text-sm font-medium uppercase tracking-wide text-muted">
        Cost and cache
      </h2>
      <Card>
        {m.calls === 0 ? (
          <p className="text-sm text-ink-2">No model calls were recorded for this run.</p>
        ) : (
          <div className="space-y-4">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-5">
              <Metric label="Total" value={usd(m.totalUsd)} />
              <Metric label="LLM calls" value={m.calls.toLocaleString('en-US')} />
              <Metric
                label="Cache hit share"
                value={formatShare(m.cacheHitShare)}
                hint="Cache-read input tokens ÷ all input tokens"
              />
              <Metric
                label="Web searches"
                value={m.webSearches.toLocaleString('en-US')}
                hint={m.webSearches > 0 ? `${usd(m.webSearchUsd)} of the total` : undefined}
              />
              <Metric
                label="Per merged PR"
                value={m.costPerMergedPrUsd === null ? '—' : usd(m.costPerMergedPrUsd)}
                hint={m.mergedPrs > 0 ? plural(m.mergedPrs, 'merged PR') : 'No PR merged yet'}
              />
            </dl>

            {segments.length > 0 && (
              <div>
                <div className="mb-1 text-[12px] text-muted">
                  Input {formatTokens(m.input.total)} tokens · output {formatTokens(m.outputTokens)}
                </div>
                <div className="flex h-2 w-full overflow-hidden bg-bg-2" aria-hidden>
                  {segments.map((s) => (
                    <div key={s.key} className={SEGMENT_CLASS[s.key]} style={{ width: `${s.share * 100}%` }} />
                  ))}
                </div>
                <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[12px] text-ink-2">
                  {segments.map((s) => (
                    <li key={s.key} className="flex items-center gap-1.5">
                      <span className={`inline-block h-2 w-2 ${SEGMENT_CLASS[s.key]}`} aria-hidden />
                      {s.label} {formatTokens(s.tokens)} ({formatShare(s.share)})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {agents.length > 0 && (
              <table className="w-full text-[13.5px]">
                <caption className="sr-only">Cost per agent, total {usd(m.totalUsd)}</caption>
                <thead>
                  <tr className="text-left text-[11.5px] uppercase tracking-wide text-muted">
                    <th scope="col" className="pb-1 font-normal">
                      Agent
                    </th>
                    <th scope="col" className="pb-1 font-normal">
                      <span className="sr-only">Share of cost</span>
                    </th>
                    <th scope="col" className="pb-1 text-right font-normal">
                      Calls
                    </th>
                    <th scope="col" className="pb-1 text-right font-normal">
                      Cache
                    </th>
                    <th scope="col" className="pb-1 text-right font-normal">
                      Cost
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {agents.map((a) => (
                    <tr key={a.agent} className="align-middle">
                      <th scope="row" className="w-[30%] py-1 pr-3 text-left font-normal text-ink">
                        <span className="block truncate">{agentLabel(a.agent)}</span>
                        {a.steps > 1 && <span className="block text-[12px] text-muted">{a.steps} steps</span>}
                      </th>
                      <td className="py-1 pr-3">
                        <div className="h-2 w-full bg-bg-2" aria-hidden>
                          <div
                            className="h-2 rounded-r-[4px] bg-accent"
                            style={{ width: `${max > 0 ? Math.max(1, (a.totalUsd / max) * 100) : 0}%` }}
                          />
                        </div>
                      </td>
                      <td className="w-[1%] whitespace-nowrap py-1 pl-3 text-right font-mono tabular-nums text-ink-2">
                        {a.calls}
                      </td>
                      <td className="w-[1%] whitespace-nowrap py-1 pl-3 text-right font-mono tabular-nums text-ink-2">
                        {formatShare(a.cacheHitShare)}
                      </td>
                      <td className="w-[1%] whitespace-nowrap py-1 pl-3 text-right font-mono tabular-nums text-ink">
                        {usd(a.totalUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t border-hair-2">
                    <th scope="row" className="pt-2 text-left font-medium text-ink">
                      Total
                    </th>
                    <td />
                    <td className="pt-2 text-right font-mono tabular-nums text-ink-2">{m.calls}</td>
                    <td className="pt-2 text-right font-mono tabular-nums text-ink-2">{formatShare(m.cacheHitShare)}</td>
                    <td className="whitespace-nowrap pt-2 text-right font-mono font-medium tabular-nums text-ink">
                      {usd(m.totalUsd)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            )}
          </div>
        )}
      </Card>
    </section>
  );
}

function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11.5px] uppercase tracking-wide text-muted">{label}</dt>
      <dd className="m-0 font-mono text-[15px] tabular-nums text-ink">{value}</dd>
      {hint && <dd className="m-0 text-[11.5px] text-muted">{hint}</dd>}
    </div>
  );
}
