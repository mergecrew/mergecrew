/**
 * Shapes the run Story reads. They mirror `/runs/:id/full` (plus the
 * run's changesets and timeline events) but only the fields the story
 * needs, so tests can build fixtures by hand. Kept free of `@/` imports
 * so vitest can load the whole `run-story` folder directly.
 */

export interface StoryToolCall {
  id: string;
  sequence: number;
  skillName: string;
  input: unknown;
  /** `{ brief, output }` on success, `{ error }` on failure. */
  output: unknown;
  isError: boolean;
  startedAt: string;
  finishedAt: string | null;
}

export interface StoryModelTurn {
  id: string;
  latencyMs: number;
  usdEstimate: number;
  occurredAt: string;
}

export interface StoryAgentStep {
  id: string;
  agentKind: string;
  status: string;
  input: unknown;
  output: unknown;
  failureReason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalUsdEstimate: number;
  modelTurns: StoryModelTurn[];
  toolCalls: StoryToolCall[];
}

export interface StoryWorkflow {
  id: string;
  workflowId: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  agentSteps: StoryAgentStep[];
}

export interface StoryIntent {
  body: string;
  sourceKey?: string | null;
  /** Set on tasks queued from a GitHub issue. */
  issueUrl?: string | null;
}

export interface StoryChangeset {
  id: string;
  title: string;
  status: string;
  prNumber: number | null;
  prUrl: string | null;
}

export interface StoryEvent {
  type: string;
  occurredAt: string;
  payload?: unknown;
}

export interface StoryInput {
  run: {
    id: string;
    status: string;
    startedAt: string | null;
    finishedAt: string | null;
    metadata?: Record<string, unknown> | null;
    /** The task saved on the run: its title and goal. */
    taskTitle?: string | null;
    taskGoal?: string | null;
  };
  workflows: StoryWorkflow[];
  intent?: StoryIntent | null;
  changesets?: StoryChangeset[];
  events?: StoryEvent[];
}
