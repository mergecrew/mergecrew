/**
 * The runner hands its pino logger to the sandbox drivers (main.ts). The
 * drivers log `(fields, msg)` like the rest of the runner, so the fields
 * (stderr, events, container names) reach the log line instead of being
 * dropped as unused printf arguments (#900).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { DockerDriver, buildSandboxDriver, type SandboxLogger } from '@mergecrew/sandbox-driver';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of String(chunk).split('\n')) if (l.trim()) lines.push(JSON.parse(l));
      cb();
    },
  });
  // The runner's logger, minus the pretty transport.
  const logger = pino({ level: 'info', base: { service: 'runner' } }, stream);
  return { logger, lines };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A stand-in docker CLI that fails every command with a stderr line. */
function failingDockerBin(stderr: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  dirs.push(dir);
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh\necho '${stderr}' >&2\nexit 1\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('sandbox drivers log through the runner logger', () => {
  it('pino satisfies the driver logger type as is', () => {
    const { logger } = capture();
    const asDriverLogger: SandboxLogger = logger;
    expect(typeof asDriverLogger.warn).toBe('function');
  });

  it('keeps the error details of a failed orphan sweep', async () => {
    const { logger, lines } = capture();
    // One recorded sandbox, so the sweep has something to inspect.
    const stateDir = mkdtempSync(join(tmpdir(), 'sandbox-state-'));
    dirs.push(stateDir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'mergecrew-run-1-aaaa1111'), '');
    const driver = new DockerDriver({
      dockerBin: failingDockerBin('Cannot connect to the Docker daemon'),
      stateDir,
      logger,
    });
    const result = await driver.purgeOrphans();
    expect(result).toEqual({ candidates: 0, removed: 0, skippedRecent: 0 });
    const line = lines.find((l) => l.event === 'runner.orphan_sweep_failed');
    expect(line).toBeDefined();
    expect(line).toMatchObject({
      level: 40,
      step: 'docker inspect',
      stderr: 'Cannot connect to the Docker daemon',
      service: 'runner',
    });
    expect(String(line!.msg)).toMatch(/^orphan sweep: docker inspect failed/);
  });

  it('keeps the fields of the process-mode banner', () => {
    const { logger, lines } = capture();
    buildSandboxDriver({ mode: 'process', logger });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'runner.sandbox_mode', mode: 'process', level: 40 });
    expect(String(lines[0]!.msg)).toMatch(/UNSANDBOXED RUNNER MODE/);
  });
});
