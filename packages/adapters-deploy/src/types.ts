export type DeployTargetKind = 'dev' | 'staging' | 'prod';

export interface DeployTargetRef {
  id: string;
  kind: DeployTargetKind;
  adapterId: string;
  config: Record<string, unknown>;
}

export interface DeployOpts {
  /** The commit to deploy: the branch's head SHA when the caller knows it. */
  ref: string;
  branch: string;
  envOverrides?: Record<string, string>;
  correlationId: string;
}

/**
 * Branch and commit for URL placeholders (`${branch}`, `${sha}`), passed
 * alongside `resolveUrlForRef`'s single `ref` by callers that know both.
 */
export interface DeployRefs {
  branch?: string;
  sha?: string;
}

export interface DeployHandle {
  externalRunId: string;
  targetId: string;
  correlationId: string;
}

export type DeployStatus =
  | { kind: 'queued' }
  | { kind: 'in_progress'; pct?: number; latestStep?: string }
  | { kind: 'success'; url: string; finishedAt: string }
  | { kind: 'failed'; reason: string; url?: string; finishedAt: string }
  | { kind: 'cancelled' };

export interface DeployResult {
  status: DeployStatus;
  url?: string;
}

export interface LogChunk {
  ts: string;
  line: string;
  step?: string;
}

export interface DeployProvider {
  readonly id:
    | 'github-actions'
    | 'vercel'
    | 'netlify'
    | 'aws-direct'
    | 'fly'
    | 'render'
    | 'railway'
    | 'external-ci';

  triggerDeploy(target: DeployTargetRef, opts: DeployOpts): Promise<DeployHandle>;
  getStatus(handle: DeployHandle): Promise<DeployStatus>;
  awaitCompletion(handle: DeployHandle, timeoutMs: number, abort: AbortSignal): Promise<DeployResult>;

  /**
   * The URL a deploy of `ref` (a branch or a commit) is reachable at,
   * when the adapter can tell without a handle. `refs` carries the
   * branch and SHA separately for adapters that template both.
   */
  resolveUrlForRef(target: DeployTargetRef, ref: string, refs?: DeployRefs): Promise<string | null>;
  fetchLogs(handle: DeployHandle, opts: { sinceMs?: number; tailLines?: number }): Promise<LogChunk[]>;

  rollbackProduction(target: DeployTargetRef, toRef: string): Promise<DeployHandle>;
}
