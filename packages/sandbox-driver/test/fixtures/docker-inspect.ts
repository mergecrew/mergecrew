/**
 * `docker inspect <id...>` outputs shaped like an old (20.10) and a
 * current (27+) Docker CLI print them, trimmed to representative
 * fields. 20.10 prints no ImageManifestDescriptor and second-precision
 * timestamps; newer CLIs print nanosecond timestamps and extra fields.
 * Both carry what the orphan sweep reads: Id, Name, Created,
 * State.{Status,Running,Paused,Restarting,FinishedAt}, Config.Labels.
 */

export const ZERO_TIME = '0001-01-01T00:00:00Z';

export interface FixtureContainer {
  id: string;
  name: string;
  status: 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';
  created: string;
  finishedAt: string;
  labels?: Record<string, string> | null;
}

function state(c: FixtureContainer) {
  const live = c.status === 'running' || c.status === 'paused' || c.status === 'restarting';
  return {
    Status: c.status,
    Running: live,
    Paused: c.status === 'paused',
    Restarting: c.status === 'restarting',
    OOMKilled: false,
    Dead: c.status === 'dead',
    Pid: live ? 4242 : 0,
    ExitCode: c.status === 'exited' ? 137 : 0,
    Error: '',
    StartedAt: c.status === 'created' ? ZERO_TIME : c.created,
    FinishedAt: c.finishedAt,
  };
}

function config(c: FixtureContainer) {
  return {
    Hostname: c.id.slice(0, 12),
    User: '1001:1001',
    Image: 'ghcr.io/mergecrew/runner-node:20',
    WorkingDir: '/workspace',
    Labels: c.labels === undefined ? {} : c.labels,
  };
}

/** Docker CLI / Engine 20.10 shape. */
export function inspect2010(containers: FixtureContainer[]): string {
  return JSON.stringify(
    containers.map((c) => ({
      Id: c.id,
      Created: c.created,
      Path: 'sh',
      Args: ['-c', 'while true; do sleep 3600; done'],
      State: state(c),
      Image: 'sha256:0123456789abcdef',
      Name: `/${c.name}`,
      RestartCount: 0,
      Driver: 'overlay2',
      Platform: 'linux',
      HostConfig: { NetworkMode: 'none', ReadonlyRootfs: true },
      Config: config(c),
    })),
    null,
    4,
  );
}

/** Docker CLI / Engine 27+ shape (extra fields, nanosecond timestamps). */
export function inspectCurrent(containers: FixtureContainer[]): string {
  return JSON.stringify(
    containers.map((c) => ({
      Id: c.id,
      Created: c.created,
      Path: 'sh',
      Args: ['-c', 'while true; do sleep 3600; done'],
      State: { ...state(c), Health: undefined },
      Image: 'sha256:0123456789abcdef',
      Name: `/${c.name}`,
      RestartCount: 0,
      Driver: 'overlayfs',
      Platform: 'linux',
      ImageManifestDescriptor: { mediaType: 'application/vnd.oci.image.manifest.v1+json', size: 1234 },
      HostConfig: { NetworkMode: 'none', ReadonlyRootfs: true },
      Config: config(c),
      NetworkSettings: { SandboxID: '', Networks: {} },
    })),
    null,
    4,
  );
}
