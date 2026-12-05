#!/usr/bin/env node
import os from 'node:os';
import { logger as rootLogger, type Logger } from './logger.js';
import {
  resolveAgentConfig,
  tokenPrefix,
  assertConfigUsable,
  type AgentConfig,
} from './config.js';
import { runSandboxOpsLoop } from './sandbox-ops-executor.js';
import { containerMountinfo, dockerPreflight } from './preflight.js';
import {
  EXIT_CONFIG,
  EXIT_TOKEN_REJECTED,
  REJECTED_EXIT_DELAY_MS,
  exitCodeFor,
  type PollerEnd,
} from './exit-codes.js';

/**
 * `mergecrew/runner-agent` CLI entry (V2.af / #764 + #774).
 *
 * Multi-token (#774): one process can host N parallel pollers, each
 * bound to a single token (one per org). The pollers run
 * independently — a stalled or busy poller for org A doesn't slow
 * down org B. Specify with repeated `--token` or with
 * `MERGECREW_AGENT_TOKENS=a,b,c`.
 *
 * Usage (see docs/runners.md#bring-your-own-runner):
 *   docker run -d --restart unless-stopped \
 *     --group-add "$(stat -c %g /var/run/docker.sock)" \
 *     -v /var/run/docker.sock:/var/run/docker.sock \
 *     -v /var/lib/mergecrew-runner:/var/lib/mergecrew-runner \
 *     ghcr.io/mergecrew/runner-agent:latest \
 *     --token mca_acme_XXXXXXXXXXXXXXXXXXXXXXXXXX \
 *     --api-url https://mergecrew.dev \
 *     --name homelab-1
 *
 * Multi-org example:
 *   docker run ghcr.io/mergecrew/runner-agent:latest \
 *     --token mca_acme_AAA... \
 *     --token mca_beta_BBB... \
 *     --api-url https://mergecrew.dev
 */
function printHelp(): void {
  process.stdout.write(
    [
      'mergecrew/runner-agent — BYO runner agent',
      '',
      'Usage:',
      '  mergecrew-runner-agent --token <bearer> --api-url <url> [options]',
      '',
      'Options:',
      '  --token <bearer>       Enrollment bearer; may be repeated for multi-org',
      '                         (or MERGECREW_AGENT_TOKEN[S]).',
      '  --api-url <url>        Mergecrew API base URL (or MERGECREW_API_URL).',
      '  --name <name>          Display name in the org settings (default: hostname).',
      '  --driver <kind>        process | docker (default: docker).',
      '  --concurrency <n>      Parallel jobs per token (default: 1).',
      '  --workspace-root <dir> Where per-run checkouts go (or',
      '                         MERGECREW_AGENT_WORKSPACE_ROOT). Default for docker:',
      '                         /var/lib/mergecrew-runner, mounted from the host at',
      '                         the same path.',
      '  --dry-run              Print resolved config and exit.',
      '  --help                 Show this message.',
      '',
      'Exit codes: 0 stopped, 1 unexpected error, 2 bad config or setup,',
      '4 token rejected (revoked or unknown; waits an hour first so a',
      'restart policy does not retry it in a loop).',
      '',
      '',
    ].join('\n'),
  );
}

function printConfig(cfg: AgentConfig): void {
  // Use a plain console line rather than the pino logger so the dry-run
  // output stays human-friendly even with `LOG_LEVEL=info`. The
  // structured logger still gets the same payload one line down for
  // anyone consuming JSON logs.
  process.stdout.write('\n');
  process.stdout.write('Resolved runner-agent config:\n');
  process.stdout.write(`  name        : ${cfg.name}\n`);
  process.stdout.write(`  apiUrl      : ${cfg.apiUrl || '<unset>'}\n`);
  process.stdout.write(`  tokens      : ${cfg.tokens.length} (${cfg.tokens.map(tokenPrefix).join(', ')})\n`);
  process.stdout.write(`  driver      : ${cfg.driver}\n`);
  process.stdout.write(`  concurrency : ${cfg.concurrency}\n`);
  process.stdout.write(`  workspace   : ${cfg.workspaceRoot}\n`);
  process.stdout.write('\n');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  let cfg: AgentConfig;
  try {
    cfg = resolveAgentConfig({
      argv,
      env: process.env,
      hostname: () => os.hostname(),
    });
  } catch (err) {
    rootLogger.error({ err: err instanceof Error ? err.message : err }, 'config error');
    process.exit(EXIT_CONFIG);
  }

  if (cfg.dryRun) {
    rootLogger.info(
      {
        name: cfg.name,
        apiUrl: cfg.apiUrl || null,
        tokenPrefixes: cfg.tokens.map(tokenPrefix),
        driver: cfg.driver,
        concurrency: cfg.concurrency,
        workspaceRoot: cfg.workspaceRoot,
      },
      'runner-agent dry-run',
    );
    printConfig(cfg);
    process.exit(0);
  }

  try {
    assertConfigUsable(cfg);
  } catch (err) {
    rootLogger.error({ err: err instanceof Error ? err.message : err }, 'config error');
    process.exit(EXIT_CONFIG);
  }

  if (cfg.driver === 'docker') {
    const problems = await dockerPreflight({
      workspaceRoot: cfg.workspaceRoot,
      env: process.env,
      mountinfo: await containerMountinfo(),
    });
    for (const p of problems) {
      rootLogger.error({ fix: p.fix }, `setup error: ${p.problem}. Fix: ${p.fix}`);
    }
    if (problems.length > 0) process.exit(EXIT_CONFIG);
  }

  // Stop signal is shared across all pollers — SIGINT/SIGTERM
  // tells every token to wind down. Promise.all on the pollers
  // resolves once they all see the flag flip + complete their
  // in-flight step.
  const stopped = { value: false };
  let wake: () => void = () => undefined;
  const onStop = () => {
    stopped.value = true;
    wake();
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);

  rootLogger.info(
    { tokens: cfg.tokens.length, apiUrl: cfg.apiUrl },
    `agent starting with ${cfg.tokens.length} token${cfg.tokens.length === 1 ? '' : 's'}`,
  );

  const ends = await Promise.all(
    cfg.tokens.map((token) => runPollerForToken(cfg, token, () => stopped.value)),
  );

  const code = exitCodeFor(ends);
  if (code === EXIT_TOKEN_REJECTED) {
    // A one-time code can't come back, and its launcher (GitHub
    // Actions, Fargate) doesn't restart: exit at once. A long-lived
    // token under `--restart unless-stopped` would otherwise be
    // retried every minute forever.
    const perStep = cfg.tokens.every((t) => t.startsWith(EXCHANGE_CODE_PREFIX));
    if (!perStep && !stopped.value) {
      rootLogger.error(
        `every token was rejected (revoked or unknown). Issue a new token on Settings → Agent tokens and start a new container with it. Exiting with code ${EXIT_TOKEN_REJECTED} in ${Math.round(REJECTED_EXIT_DELAY_MS / 60_000)} minutes; docker stop / Ctrl-C exits now.`,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, REJECTED_EXIT_DELAY_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    process.exit(EXIT_TOKEN_REJECTED);
  }

  rootLogger.info('agent shutdown complete');
}

interface PolledJob {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  stepId: string;
  agentRef: string;
  /** Verifies this step's sandbox-op signatures. Set by the API. */
  opsKey?: string;
}

/**
 * One poller's lifecycle: /hello, then long-poll forever (or until
 * stopped), processing one job at a time.
 *
 * A per-poller logger carries the token prefix as a base field so
 * multi-org operators can grep their logs by org without reading
 * full tokens. Multiple pollers' lines interleave but stay
 * distinguishable.
 */
async function runPollerForToken(
  cfg: AgentConfig,
  tokenOrCode: string,
  isStopped: () => boolean,
): Promise<PollerEnd> {
  const log = rootLogger.child({ token: tokenPrefix(tokenOrCode) });
  const perStep = tokenOrCode.startsWith(EXCHANGE_CODE_PREFIX);
  let jobsRun = 0;

  let token = tokenOrCode;
  if (perStep) {
    try {
      token = await exchangeCodeForToken(cfg, tokenOrCode);
      log.info('exchanged one-time code for a step token');
    } catch (err) {
      log.error(
        { err: err instanceof Error ? err.message : err },
        'exchange: could not redeem the one-time code (used, expired or unknown); this poller will exit',
      );
      return 'rejected';
    }
  }

  try {
    const helloRes = await callApi(cfg, token, '/v1/runner-agent/hello', {
      agentVersion: AGENT_VERSION,
    });
    if (helloRes.status === 401) {
      log.error('401 from /hello — token revoked or unknown; this poller will exit');
      return 'rejected';
    }
    if (!helloRes.ok) {
      log.warn({ status: helloRes.status }, 'hello: unexpected status, proceeding anyway');
    } else {
      const body = (await helloRes.json()) as { agentName?: string; orgSlug?: string };
      log.info({ agentName: body.agentName, orgSlug: body.orgSlug }, 'agent online');
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err },
      'hello: request failed, proceeding to poll loop',
    );
  }

  while (!isStopped()) {
    let job: PolledJob | null = null;
    try {
      job = await pollNext(cfg, token, log);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 401 from /poll is terminal for this token — keep retrying
      // would spam the API. Other tokens are unaffected because
      // they each have their own runPollerForToken.
      if (msg.includes('401 unauthorized')) {
        // A per-step token is retired when its step ends: that 401
        // after the job is the normal way out.
        return perStep && jobsRun > 0 ? 'finished' : 'rejected';
      }
      log.warn({ err: msg }, 'poll: request failed, will retry');
      await sleep(POLL_BACKOFF_MS);
      continue;
    }
    if (!job) continue;
    log.info(
      { stepId: job.stepId, runId: job.runId, agentRef: job.agentRef },
      'picked up job — switching to sandbox-ops mode',
    );
    await runSandboxOpsLoop({
      cfg,
      token,
      stepId: job.stepId,
      opsKey: job.opsKey ?? '',
      logger: log,
      isStopped,
    });
    jobsRun++;
  }
  return 'stopped';
}

/**
 * Per-step agents are launched with a one-time code rather than a
 * token. Redeem it once for the step token; a second redeem fails, so a
 * code that leaked into a log after this point is useless.
 */
async function exchangeCodeForToken(cfg: AgentConfig, code: string): Promise<string> {
  const url = new URL('/v1/runner-agent/exchange', cfg.apiUrl).toString();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) throw new Error(`exchange: ${res.status}`);
  const body = (await res.json()) as { token?: string };
  if (!body.token) throw new Error('exchange: response had no token');
  return body.token;
}

async function callApi(
  cfg: AgentConfig,
  token: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const url = new URL(path, cfg.apiUrl).toString();
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function pollNext(
  cfg: AgentConfig,
  token: string,
  log: Logger,
): Promise<PolledJob | null> {
  const res = await callApi(cfg, token, `/v1/runner-agent/poll?timeout=${POLL_TIMEOUT_SEC}`);
  if (res.status === 401) {
    log.error('401 from /poll — token revoked or unknown; this poller will exit');
    // Throw so the caller breaks out — we don't want to exit the
    // whole process when one token of N goes bad.
    throw new Error('poll: 401 unauthorized');
  }
  if (!res.ok) {
    // 429 means this org already has the maximum number of long-polls
    // open; any other status is unexpected. Either way back off rather
    // than re-polling at once.
    log.warn({ status: res.status }, 'poll: unexpected status, backing off');
    await sleep(POLL_BACKOFF_MS);
    return null;
  }
  const body = (await res.json()) as { kind: 'idle' } | ({ kind: 'job' } & PolledJob);
  if (body.kind === 'idle') return null;
  const { kind: _kind, ...job } = body;
  return job;
}

const AGENT_VERSION = '0.1.0';
const EXCHANGE_CODE_PREFIX = 'mcx_';
const POLL_TIMEOUT_SEC = 30;
const POLL_BACKOFF_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((err) => {
  rootLogger.error({ err: err instanceof Error ? err.message : err }, 'unhandled error');
  process.exit(1);
});
