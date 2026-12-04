import type { SandboxDriver, SandboxHandle } from '@mergecrew/sandbox-driver';

export interface SandboxGuard {
  /** Delegates to the real driver and remembers every sandbox it starts until it is stopped. */
  driver: SandboxDriver;
  /** Sandboxes started through `driver` and not stopped yet. */
  live(): SandboxHandle[];
  /** Stop every sandbox still running. Never throws; returns how many it stopped. */
  stopAll(): Promise<number>;
}

/**
 * Wrap a sandbox driver so a step can't leave a sandbox behind.
 *
 * `runStep` stops its sandbox on the normal path. The guard covers every
 * other exit: an early return that forgets to stop, or an exception
 * anywhere after the sandbox started (a skill, the database, the model
 * provider). `runStep` calls `stopAll()` in a `finally`.
 */
export function guardSandboxes(
  driver: SandboxDriver,
  onStopError?: (handle: SandboxHandle, err: unknown) => void,
): SandboxGuard {
  const live = new Map<string, SandboxHandle>();
  const guarded: SandboxDriver = {
    get name() {
      return driver.name;
    },
    async start(opts) {
      const handle = await driver.start(opts);
      live.set(handle.id, handle);
      return handle;
    },
    exec: (handle, opts) => driver.exec(handle, opts),
    readFile: (handle, relPath) => driver.readFile(handle, relPath),
    writeFile: (handle, relPath, data) => driver.writeFile(handle, relPath, data),
    kill: (handle, signal) => driver.kill(handle, signal),
    async stop(handle) {
      live.delete(handle.id);
      await driver.stop(handle);
    },
  };
  return {
    driver: guarded,
    live: () => [...live.values()],
    async stopAll() {
      const handles = [...live.values()];
      live.clear();
      let stopped = 0;
      for (const handle of handles) {
        try {
          await driver.stop(handle);
          stopped += 1;
        } catch (err) {
          onStopError?.(handle, err);
        }
      }
      return stopped;
    },
  };
}
