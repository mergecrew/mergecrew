import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  buildSandboxDriverAsync,
  type SandboxDriver,
  type SandboxHandle,
  type SandboxStartOpts,
  type ExecOpts,
} from '@mergecrew/sandbox-driver';
import { defaultWorkspaceRoot, type AgentConfig } from './config.js';
import type { Logger } from './logger.js';
import {
  OpVerificationError,
  OpVerifier,
  isSafeId,
  sanitizeStartOpts,
  type SignedOpWire,
} from './op-verifier.js';

/**
 * Agent-side executor for the V2.ag BYO step (ADR-0009 step 3).
 *
 * Once the agent claims a job via /poll, it stops polling /poll and
 * switches into "sandbox-ops mode" for that stepId — long-polls the
 * deployment for SandboxDriver ops the supervisor is emitting via
 * HttpSandboxDriver, executes each op against a local SandboxDriver
 * (process or docker, per the agent's --driver), and posts results.
 *
 * The loop exits when:
 *
 *   - The agent receives `MAX_CONSECUTIVE_IDLES` idle responses in a
 *     row (~heuristic for "supervisor finished this step"). The
 *     supervisor-side stop signal is step 4; this is the placeholder.
 *   - `stop()` was requested (SIGINT/SIGTERM).
 *
 * The agent does NOT report step events / outcome — those are now
 * the supervisor's responsibility (the supervisor runs `runStep` and
 * the agent is just its sandbox).
 *
 * Every op must carry the API's signature for this step (see
 * `op-verifier.ts`); unsigned, mis-signed, replayed or foreign-step ops
 * are refused without running. `start` never mounts host paths it was
 * sent.
 */

interface OpEnvelope {
  opId: string;
  op: string;
  args: unknown;
}

interface PollOpsResponse extends SignedOpWire {
  kind: 'idle' | 'op';
}

const MAX_CONSECUTIVE_IDLES = 5;
const SANDBOX_OP_POLL_TIMEOUT_SEC = 30;
const BUSY_BACKOFF_MS = 2_000;

export interface SandboxOpsLoopDeps {
  cfg: AgentConfig;
  /**
   * Per-poller bearer (#774). Each multi-org poller passes its own
   * token here so the sandbox-ops calls authenticate against the
   * right org's API surface.
   */
  token: string;
  stepId: string;
  /** Key (base64url) that verifies this step's ops; from `/poll`. */
  opsKey: string;
  logger: Logger;
  isStopped: () => boolean;
}

export async function runSandboxOpsLoop(deps: SandboxOpsLoopDeps): Promise<void> {
  const { cfg, token, stepId, logger, isStopped } = deps;
  let verifier: OpVerifier;
  try {
    verifier = new OpVerifier(stepId, deps.opsKey);
  } catch (err) {
    logger.error(
      { stepId, err: err instanceof Error ? err.message : err },
      'agent: job has no valid ops key (API too old?); refusing the step',
    );
    return;
  }
  const driver = await buildLocalDriver(cfg);
  let handle: SandboxHandle | null = null;
  let idles = 0;

  try {
    while (!isStopped() && idles < MAX_CONSECUTIVE_IDLES) {
      const wire = await pollNextOp(cfg, token, stepId, logger);
      if (wire === 'busy') continue;
      if (!wire) {
        idles++;
        continue;
      }
      idles = 0;

      let popped: OpEnvelope;
      try {
        popped = verifier.verify(wire);
      } catch (err) {
        if (!(err instanceof OpVerificationError)) throw err;
        logger.warn(
          { stepId, opId: wire.opId, op: wire.op, err: err.message },
          'agent: refused a sandbox op that failed verification',
        );
        continue;
      }

      // Supervisor-emitted exit signal (V2.ag step 4). The supervisor
      // pushes this in a finally block after runStep returns, so the
      // agent exits immediately instead of burning the idle heuristic.
      if (popped.op === 'step-done') {
        logger.info({ stepId }, 'agent: step-done signal received');
        break;
      }

      try {
        const result = await executeOp(driver, handle, popped, logger, cfg.workspaceRoot);
        if (popped.op === 'start') {
          handle = result as SandboxHandle;
        }
        await postOpResult(cfg, token, stepId, popped.opId, { ok: true, result }, logger);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(
          { stepId, opId: popped.opId, op: popped.op, err: message },
          'agent: sandbox op execution failed; reporting back to supervisor',
        );
        await postOpResult(
          cfg,
          token,
          stepId,
          popped.opId,
          { ok: false, error: { message } },
          logger,
        );
      }
    }
    logger.info(
      { stepId, reason: isStopped() ? 'stop' : 'idle_timeout' },
      'agent: exiting sandbox-ops loop',
    );
  } finally {
    if (handle) {
      await driver.stop(handle).catch((err: unknown) => {
        logger.warn(
          { stepId, err: err instanceof Error ? err.message : err },
          'agent: failed to stop local sandbox; will leak this handle',
        );
      });
    }
  }
}

async function buildLocalDriver(cfg: AgentConfig): Promise<SandboxDriver> {
  // Reuse the supervisor's driver factory. The agent only supports
  // `process` and `docker` for v1 — k8s / fargate on the agent
  // side would defeat the purpose (the agent IS the sandbox host).
  if (cfg.driver !== 'process' && cfg.driver !== 'docker') {
    throw new Error(`unsupported agent driver: ${cfg.driver}`);
  }
  return buildSandboxDriverAsync({ mode: cfg.driver });
}

export async function executeOp(
  driver: SandboxDriver,
  handle: SandboxHandle | null,
  envelope: OpEnvelope,
  logger: Logger,
  /** Root for per-run workspaces; the agent's `--workspace-root`. */
  workspaceRoot: string = defaultWorkspaceRoot('process'),
): Promise<unknown> {
  const { op, args } = envelope;
  logger.debug({ op, opId: envelope.opId }, 'agent: executing op');

  if (op === 'start') {
    const runId = (args as Partial<SandboxStartOpts> | null)?.runId;
    if (!isSafeId(runId)) throw new Error('start: invalid runId');
    // The supervisor's workspacePath is its own host path; the agent
    // always uses its own per-run dir, and drops cache mounts and any
    // other option that would bind a host path into the sandbox.
    const agentLocal = await ensureAgentWorkspace(workspaceRoot, runId);
    const started = await driver.start(sanitizeStartOpts(args, agentLocal));
    return started;
  }

  if (!handle) {
    throw new Error(`op "${op}" requires an active sandbox handle (no prior start)`);
  }

  if (op === 'exec') {
    return driver.exec(handle, args as ExecOpts);
  }
  if (op === 'readFile') {
    const { relPath } = args as { relPath: string };
    const buf = await driver.readFile(handle, relPath);
    return { base64: Buffer.from(buf).toString('base64') };
  }
  if (op === 'writeFile') {
    const { relPath, base64 } = args as { relPath: string; base64: string };
    await driver.writeFile(handle, relPath, Buffer.from(base64, 'base64'));
    return { ok: true };
  }
  if (op === 'kill') {
    const { signal } = (args as { signal?: NodeJS.Signals }) ?? {};
    await driver.kill(handle, signal);
    return { ok: true };
  }
  if (op === 'stop') {
    await driver.stop(handle);
    return { ok: true };
  }
  throw new Error(`unknown sandbox op: ${op}`);
}

async function ensureAgentWorkspace(root: string, runId: string): Promise<string> {
  const dir = path.join(root, runId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function pollNextOp(
  cfg: AgentConfig,
  token: string,
  stepId: string,
  logger: Logger,
): Promise<SignedOpWire | null | 'busy'> {
  const url = new URL('/v1/runner-agent/sandbox-ops-poll', cfg.apiUrl).toString();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ stepId, timeoutSec: SANDBOX_OP_POLL_TIMEOUT_SEC }),
  });
  if (res.status === 401) {
    // Don't exit the whole process — that would kill all sibling
    // pollers. Throw and let the caller (runSandboxOpsLoop) skip
    // this iteration; the next /poll will hit 401 too and the
    // outer runPollerForToken loop bails for this token only.
    throw new Error('sandbox-ops-poll: 401 unauthorized');
  }
  if (res.status === 429) {
    // The org is at its long-poll limit on the API. Wait and retry
    // without counting this as an idle round.
    await new Promise((resolve) => setTimeout(resolve, BUSY_BACKOFF_MS));
    return 'busy';
  }
  if (!res.ok) {
    logger.warn({ status: res.status, stepId }, 'agent: sandbox-ops-poll unexpected status');
    await new Promise((resolve) => setTimeout(resolve, BUSY_BACKOFF_MS));
    return null;
  }
  const body = (await res.json()) as PollOpsResponse;
  if (body.kind === 'idle') return null;
  if (!body.op) return null;
  const { kind: _kind, ...wire } = body;
  return wire;
}

async function postOpResult(
  cfg: AgentConfig,
  token: string,
  stepId: string,
  opId: string,
  envelope: { ok: boolean; result?: unknown; error?: { message: string; kind?: string } },
  logger: Logger,
): Promise<void> {
  const url = new URL(
    `/v1/runner-agent/sandbox-ops/${encodeURIComponent(stepId)}/${encodeURIComponent(opId)}/result`,
    cfg.apiUrl,
  ).toString();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(envelope),
  });
  if (!res.ok) {
    logger.warn(
      { status: res.status, stepId, opId },
      'agent: failed to post sandbox op result — supervisor will time out',
    );
  }
}
