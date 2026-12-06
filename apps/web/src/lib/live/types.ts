/**
 * Shapes served by `GET /v1/orgs/:slug/projects/:projectSlug/live` and
 * its `/stream` SSE feed (#957). Mirrors `apps/api/src/modules/run/live.service.ts`.
 */

export interface LiveEvent {
  id: string;
  runId: string;
  type: string;
  at: string;
  stepId: string | null;
  agentKind: string | null;
  p: {
    agentRef?: string;
    name?: string;
    brief?: string;
    isError?: boolean;
    workflowId?: string;
    prNumber?: number;
    prUrl?: string;
    reason?: string;
  };
}

/** One agent step of a run (per-agent timings). */
export interface LiveStep {
  id: string;
  /** The lifecycle agent ref, i.e. the graph node it belongs to. */
  ref: string;
  kind: string;
  /** 1-based: the agent's Nth step in the run (review loops, retries). */
  attempt: number;
  /** pending | running | paused_gate | paused_rate_limit | done | failed | cancelled | skipped */
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  usd: number;
}

export interface LiveRunSummary {
  id: string;
  status: string;
  scheduledAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  trigger: 'manual' | 'scheduled' | string;
  title: string | null;
  totalUsd: number;
  pr: { url: string; number: number | null; title: string | null } | null;
  /** The GitHub issue the run's task came from. */
  issue?: { url: string; number: number | null } | null;
  /** The run's agent steps, oldest first. Absent from older API versions. */
  steps?: LiveStep[];
}

export interface LiveActiveRun extends LiveRunSummary {
  events: LiveEvent[];
}

export interface LiveSnapshot {
  generatedAt: string;
  active: LiveActiveRun[];
  recent: LiveRunSummary[];
  queued: {
    total: number;
    items: Array<{ id: string; title: string; createdAt: string; issue?: { url: string; number: number | null } | null }>;
  };
  spend: { todayUsd: number; dailyCapUsd: number | null };
  schedule: { enabled: boolean; cron: string; timezone: string; nextFireAt: string | null } | null;
  paused: boolean;
}
