import { describe, expect, it, vi } from 'vitest';
import type { SandboxDriver, SandboxHandle, SandboxStartOpts } from '@mergecrew/sandbox-driver';
import { guardSandboxes } from '../src/sandbox-guard.js';

function fakeDriver() {
  let n = 0;
  const stopped: string[] = [];
  const driver: SandboxDriver = {
    name: 'fake',
    start: vi.fn(
      async (_o: SandboxStartOpts): Promise<SandboxHandle> => ({
        id: `sbx-${++n}`,
        driver: 'fake',
        workspacePath: '/w',
      }),
    ),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false })),
    readFile: vi.fn(async () => Buffer.from('')),
    writeFile: vi.fn(async () => {}),
    kill: vi.fn(async () => {}),
    stop: vi.fn(async (h: SandboxHandle) => {
      stopped.push(h.id);
    }),
  };
  return { driver, stopped };
}

const opts = { runId: 'r', projectId: 'p', organizationId: 'o', workspacePath: '/w' };

describe('guardSandboxes', () => {
  it('tracks started sandboxes until they are stopped', async () => {
    const { driver, stopped } = fakeDriver();
    const g = guardSandboxes(driver);
    expect(g.driver.name).toBe('fake');
    const a = await g.driver.start(opts);
    const b = await g.driver.start(opts);
    expect(g.live().map((h) => h.id)).toEqual(['sbx-1', 'sbx-2']);
    await g.driver.stop(a);
    expect(g.live().map((h) => h.id)).toEqual(['sbx-2']);
    expect(await g.stopAll()).toBe(1);
    expect(stopped).toEqual(['sbx-1', 'sbx-2']);
    expect(g.live()).toEqual([]);
    void b;
  });

  it('stops a sandbox left behind when the step throws', async () => {
    const { driver, stopped } = fakeDriver();
    const g = guardSandboxes(driver);
    const step = async () => {
      try {
        await g.driver.start(opts);
        throw new Error('model provider down');
      } finally {
        await g.stopAll();
      }
    };
    await expect(step()).rejects.toThrow(/model provider down/);
    expect(stopped).toEqual(['sbx-1']);
  });

  it('keeps going and reports when a stop fails', async () => {
    const { driver } = fakeDriver();
    (driver.stop as any).mockImplementationOnce(async () => {
      throw new Error('daemon gone');
    });
    const errors: string[] = [];
    const g = guardSandboxes(driver, (h, err) => errors.push(`${h.id}: ${(err as Error).message}`));
    await g.driver.start(opts);
    await g.driver.start(opts);
    expect(await g.stopAll()).toBe(1);
    expect(errors).toEqual(['sbx-1: daemon gone']);
  });

  it('delegates exec, file I/O and kill to the real driver', async () => {
    const { driver } = fakeDriver();
    const g = guardSandboxes(driver);
    const h = await g.driver.start(opts);
    await g.driver.exec(h, { cmd: 'true', args: [] });
    await g.driver.readFile(h, 'a');
    await g.driver.writeFile(h, 'a', 'b');
    await g.driver.kill(h);
    expect(driver.exec).toHaveBeenCalledOnce();
    expect(driver.readFile).toHaveBeenCalledWith(h, 'a');
    expect(driver.writeFile).toHaveBeenCalledWith(h, 'a', 'b');
    expect(driver.kill).toHaveBeenCalledOnce();
  });
});
