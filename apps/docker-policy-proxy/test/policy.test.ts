import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { policyFromEnv } from '../src/config.js';
import {
  PolicyError,
  checkContainerCreate,
  checkImagePull,
  type CreatePolicy,
} from '../src/policy.js';

/**
 * Bodies the docker CLI sends for the sandbox driver's `docker create`,
 * captured from the CLI the runner image ships (Debian's docker.io 20.10)
 * and from a current one (29.x).
 */
function fixture(name: string): Record<string, any> {
  return JSON.parse(readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
}

const NAME = 'mergecrew-11111111-2222-3333-4444-555555555555-abcdef01';
const q = (extra: Record<string, string> = {}) => new URLSearchParams({ name: NAME, ...extra });

const POLICY: CreatePolicy = policyFromEnv({
  DOCKER_POLICY_SANDBOX_USER: '10003:10003',
  RUNNER_WORKSPACE_ROOT: '/var/mergecrew/work',
  RUNNER_CACHE_ROOT: '/var/mergecrew/cache',
  RUNNER_OCI_RUNTIME: 'runc',
});

/** The current CLI's body for the driver's create, which the policy accepts. */
function good(): Record<string, any> {
  return fixture('create-cli-29.json');
}

function refuse(body: unknown, msg: RegExp, policy = POLICY, query = q()) {
  expect(() => checkContainerCreate(body, query, policy)).toThrow(PolicyError);
  expect(() => checkContainerCreate(body, query, policy)).toThrow(msg);
}

function withHost(patch: Record<string, unknown>): Record<string, any> {
  const b = good();
  Object.assign(b.HostConfig, patch);
  return b;
}

describe('checkContainerCreate: allowed', () => {
  it("accepts the driver's create as the current docker CLI sends it", () => {
    const { body, query } = checkContainerCreate(good(), q(), POLICY);
    expect(body.User).toBe('10003:10003');
    expect(query.toString()).toBe(`name=${NAME}`);
  });

  it("accepts the driver's create as the runner image's docker CLI (20.10) sends it", () => {
    const policy = policyFromEnv({
      DOCKER_POLICY_SANDBOX_USER: '10003:10003',
      RUNNER_EGRESS_NETWORK: 'mergecrew-egress',
    });
    expect(() => checkContainerCreate(fixture('create-cli-20.10.json'), q(), policy)).not.toThrow();
  });

  it('accepts a sandbox on the internal sandbox network (RUNNER_SANDBOX_NETWORK), and no other', () => {
    const policy = policyFromEnv({
      DOCKER_POLICY_SANDBOX_USER: '10003:10003',
      RUNNER_OCI_RUNTIME: 'runc',
      RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox',
    });
    // The docker CLI (29.x) sends `--network <user-defined>` as NetworkMode
    // with an empty EndpointsConfig.
    const b = withHost({ NetworkMode: 'mergecrew-sandbox' });
    expect(() => checkContainerCreate(b, q(), policy)).not.toThrow();
    refuse(withHost({ NetworkMode: 'mergecrew-sandbox' }), /NetworkMode/);
    refuse(withHost({ NetworkMode: 'mergecrew-egress' }), /NetworkMode/, policy);
    refuse(
      {
        ...withHost({ NetworkMode: 'mergecrew-sandbox' }),
        NetworkingConfig: {
          EndpointsConfig: { 'mergecrew-sandbox': { Aliases: ['runner-egress-proxy'] } },
        },
      },
      /EndpointsConfig/,
      policy,
    );
  });

  it('accepts the default image from any registry, and unknown fields left at their zero value', () => {
    const policy = { ...POLICY, defaultImage: 'registry.example.com/team/sandbox:1' };
    const b = good();
    b.Image = 'registry.example.com/team/sandbox:1';
    b.HostConfig.SomeFutureField = null;
    b.HostConfig.AnotherFutureFlag = false;
    b.FutureTopLevel = '';
    expect(() => checkContainerCreate(b, q(), policy)).not.toThrow();
  });

  it("accepts the driver's 512m tmpfs mounts whatever the memory ceiling", () => {
    const policy = policyFromEnv({
      DOCKER_POLICY_SANDBOX_USER: '10003:10003',
      RUNNER_OCI_RUNTIME: 'runc',
      RUNNER_SANDBOX_MAX_MEMORY: '256Mi',
    });
    const b = good();
    b.HostConfig.Memory = 256 * 1024 * 1024;
    expect(() => checkContainerCreate(b, q(), policy)).not.toThrow();
  });

  it('forwards a canonical query (name and platform only)', () => {
    const { query } = checkContainerCreate(good(), q({ platform: 'linux/amd64' }), POLICY);
    expect(query.toString()).toBe(`name=${NAME}&platform=linux%2Famd64`);
  });
});

describe('checkContainerCreate: refused HostConfig fields', () => {
  it.each([
    ['Privileged', { Privileged: true }, /Privileged/],
    ['CapAdd', { CapAdd: ['SYS_ADMIN'] }, /CapAdd/],
    ['CapAdd ALL', { CapAdd: ['ALL'] }, /CapAdd/],
    ['CapDrop without ALL', { CapDrop: ['NET_RAW'] }, /CapDrop: must include ALL/],
    ['CapDrop missing', { CapDrop: null }, /CapDrop: must include ALL/],
    [
      'Devices',
      {
        Devices: [
          { PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' },
        ],
      },
      /Devices/,
    ],
    ['DeviceCgroupRules', { DeviceCgroupRules: ['a *:* rwm'] }, /DeviceCgroupRules/],
    ['DeviceRequests', { DeviceRequests: [{ Driver: 'nvidia', Count: -1 }] }, /DeviceRequests/],
    ['PidMode host', { PidMode: 'host' }, /PidMode/],
    ['PidMode container', { PidMode: 'container:mergecrew-api' }, /PidMode/],
    ['IpcMode host', { IpcMode: 'host' }, /IpcMode/],
    ['IpcMode container', { IpcMode: 'container:x' }, /IpcMode/],
    ['UTSMode host', { UTSMode: 'host' }, /UTSMode/],
    ['UsernsMode host', { UsernsMode: 'host' }, /UsernsMode/],
    ['CgroupnsMode host', { CgroupnsMode: 'host' }, /CgroupnsMode/],
    ['NetworkMode host', { NetworkMode: 'host' }, /NetworkMode/],
    ['NetworkMode bridge', { NetworkMode: 'bridge' }, /NetworkMode/],
    ['NetworkMode container', { NetworkMode: 'container:mergecrew-api' }, /NetworkMode/],
    ['NetworkMode missing', { NetworkMode: undefined }, /NetworkMode/],
    [
      'seccomp unconfined',
      { SecurityOpt: ['no-new-privileges', 'seccomp=unconfined'] },
      /seccomp=unconfined/,
    ],
    [
      'apparmor unconfined',
      { SecurityOpt: ['no-new-privileges', 'apparmor=unconfined'] },
      /apparmor=unconfined/,
    ],
    ['label disable', { SecurityOpt: ['no-new-privileges', 'label=disable'] }, /label=disable/],
    [
      'systempaths unconfined',
      { SecurityOpt: ['no-new-privileges', 'systempaths=unconfined'] },
      /systempaths/,
    ],
    ['no-new-privileges missing', { SecurityOpt: [] }, /no-new-privileges/],
    [
      'no-new-privileges false',
      { SecurityOpt: ['no-new-privileges:false'] },
      /no-new-privileges:false/,
    ],
    ['ReadonlyRootfs false', { ReadonlyRootfs: false }, /ReadonlyRootfs: must be true/],
    ['bind of /', { Binds: ['/:/host'] }, /Binds\[0\]: source "\/" is not below/],
    ['bind outside the roots', { Binds: ['/etc:/etc2:ro'] }, /not below/],
    ['bind of a whole root', { Binds: ['/var/mergecrew/work:/w:ro'] }, /not below/],
    ['bind of a whole root, trailing slash', { Binds: ['/var/mergecrew/cache/:/c'] }, /not below/],
    [
      'bind of the Docker socket',
      { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
      /not below/,
    ],
    ['bind with ..', { Binds: ['/var/mergecrew/work/../../etc:/x'] }, /normalised/],
    ['bind of a sibling root', { Binds: ['/var/mergecrew/workx:/x'] }, /not below/],
    ['bind relative', { Binds: ['data:/x'] }, /absolute/],
    ['bind with propagation', { Binds: ['/var/mergecrew/work/a:/x:rshared'] }, /mode/],
    ['bind with relabel', { Binds: ['/var/mergecrew/work/a:/x:Z'] }, /mode/],
    ['bind onto /', { Binds: ['/var/mergecrew/work/a:/'] }, /absolute path other than/],
    ['Mounts', { Mounts: [{ Type: 'bind', Source: '/', Target: '/host' }] }, /Mounts/],
    [
      'Mounts volume',
      {
        Mounts: [
          {
            Type: 'volume',
            Source: 'x',
            Target: '/x',
            VolumeOptions: {
              DriverConfig: { Name: 'local', Options: { type: 'none', device: '/', o: 'bind' } },
            },
          },
        ],
      },
      /Mounts/,
    ],
    ['VolumesFrom', { VolumesFrom: ['mergecrew-api'] }, /VolumesFrom/],
    ['VolumeDriver', { VolumeDriver: 'nfs' }, /VolumeDriver/],
    ['Runtime other', { Runtime: 'sysbox-runc' }, /Runtime/],
    ['Runtime empty when one is required', { Runtime: '' }, /Runtime/],
    ['CgroupParent', { CgroupParent: '/' }, /CgroupParent/],
    ['Sysctls', { Sysctls: { 'net.ipv4.ip_forward': '1' } }, /Sysctls/],
    ['ShmSize over the ceiling', { ShmSize: 8 * 1024 ** 3 }, /ShmSize/],
    ['Memory over the ceiling', { Memory: 64 * 1024 ** 3 }, /Memory/],
    ['Memory unlimited', { Memory: 0 }, /Memory/],
    ['NanoCpus over the ceiling', { NanoCpus: 64e9 }, /NanoCpus/],
    ['NanoCpus unlimited', { NanoCpus: 0 }, /NanoCpus/],
    ['CpuQuota instead of NanoCpus', { CpuQuota: 400000 }, /CpuQuota/],
    ['CpusetCpus', { CpusetCpus: '0-63' }, /CpusetCpus/],
    ['CpuShares', { CpuShares: 262144 }, /CpuShares/],
    ['PidsLimit unlimited', { PidsLimit: -1 }, /PidsLimit/],
    ['PidsLimit missing', { PidsLimit: null }, /PidsLimit: is required/],
    ['PidsLimit over the ceiling', { PidsLimit: 1_000_000 }, /PidsLimit/],
    ['MemorySwap unlimited', { MemorySwap: -1 }, /MemorySwap/],
    ['OomKillDisable', { OomKillDisable: true }, /OomKillDisable/],
    ['OomScoreAdj', { OomScoreAdj: -1000 }, /OomScoreAdj/],
    ['BlkioWeight', { BlkioWeight: 1000 }, /BlkioWeight/],
    ['Ulimits other than nofile', { Ulimits: [{ Name: 'memlock', Soft: -1, Hard: -1 }] }, /nofile/],
    [
      'Ulimits nofile over the ceiling',
      { Ulimits: [{ Name: 'nofile', Soft: 1 << 24, Hard: 1 << 24 }] },
      /Hard/,
    ],
    ['GroupAdd', { GroupAdd: ['999'] }, /GroupAdd/],
    ['PortBindings', { PortBindings: { '22/tcp': [{ HostPort: '2222' }] } }, /PortBindings/],
    ['PublishAllPorts', { PublishAllPorts: true }, /PublishAllPorts/],
    ['ExtraHosts', { ExtraHosts: ['api:10.0.0.1'] }, /ExtraHosts/],
    ['Links', { Links: ['mergecrew-api:api'] }, /Links/],
    [
      'LogConfig driver',
      { LogConfig: { Type: 'syslog', Config: { 'syslog-address': 'udp://x:514' } } },
      /LogConfig/,
    ],
    [
      'RestartPolicy always',
      { RestartPolicy: { Name: 'always', MaximumRetryCount: 0 } },
      /RestartPolicy/,
    ],
    ['MaskedPaths emptied', { MaskedPaths: [] }, /MaskedPaths/],
    ['ReadonlyPaths emptied', { ReadonlyPaths: [] }, /ReadonlyPaths/],
    ['StorageOpt', { StorageOpt: { size: '1T' } }, /StorageOpt/],
    ['Annotations', { Annotations: { 'io.kubernetes.cri-o.Devices': '/dev/kmsg' } }, /Annotations/],
    ['Isolation', { Isolation: 'hyperv' }, /Isolation/],
    ['ContainerIDFile', { ContainerIDFile: '/tmp/x' }, /ContainerIDFile/],
    ['Tmpfs without a size', { Tmpfs: { '/tmp': 'rw' } }, /size=/],
    ['Tmpfs over the ceiling', { Tmpfs: { '/tmp': 'size=2g' } }, /size=/],
    ['Tmpfs odd option', { Tmpfs: { '/tmp': 'size=1m,dev' } }, /option not allowed/],
    ['Dns not an IP', { Dns: ['dns.example.com'] }, /IP address/],
    ['DnsOptions', { DnsOptions: ['ndots:0'] }, /DnsOptions/],
    ['unknown field set', { SomeFutureField: true }, /unknown field/],
    ['unknown field object', { SomeFutureField: { a: 1 } }, /unknown field/],
    ['case variant of a field', { privileged: true }, /privileged: unexpected key/],
    ['case variant set to a default', { readonlyRootfs: false }, /readonlyRootfs: unexpected key/],
    ['case variant of the user', { cApDrop: null }, /unexpected key/],
    ['non-ASCII key', { 'Privil\u0435ged': true }, /unexpected key/],
  ])('%s', (_label, patch, msg) => {
    refuse(withHost(patch), msg);
  });
});

describe('checkContainerCreate: refused Config fields and request shape', () => {
  const top = (patch: Record<string, unknown>) => Object.assign(good(), patch);
  it.each([
    ['User root', { User: 'root' }, /User/],
    ['User 0', { User: '0' }, /User/],
    ['User 0:0', { User: '0:0' }, /User/],
    ['User another uid', { User: '10001:10001' }, /User/],
    ['User unset', { User: '' }, /User/],
    ['User missing', { User: undefined }, /User/],
    ['user case variant', { user: '' }, /unexpected key/],
    ['Image from another registry', { Image: 'evil.example.com/x:1' }, /allowed registry/],
    ['Image from a Docker Hub user', { Image: 'someone/tool:1' }, /allowed registry/],
    ['Image by id', { Image: 'sha256:' + 'a'.repeat(64) }, /image ids/],
    ['Image by short id', { Image: 'abcdef123456' }, /image ids/],
    ['Image invalid', { Image: '-v /:/x' }, /invalid image/],
    ['Image missing', { Image: undefined }, /Image/],
    ['Volumes (anonymous volumes)', { Volumes: { '/data': {} } }, /Volumes/],
    ['ExposedPorts', { ExposedPorts: { '22/tcp': {} } }, /ExposedPorts/],
    ['Hostname', { Hostname: 'api' }, /Hostname/],
    ['Healthcheck', { Healthcheck: { Test: ['CMD', 'true'] } }, /Healthcheck/],
    [
      'NetworkingConfig endpoint',
      {
        NetworkingConfig: {
          EndpointsConfig: { none: { IPAMConfig: { IPv4Address: '10.0.0.2' } } },
        },
      },
      /EndpointsConfig/,
    ],
    ['WorkingDir relative', { WorkingDir: '../x' }, /WorkingDir/],
    ['unknown top-level field set', { Future: 'x' }, /unknown field/],
  ])('%s', (_label, patch, msg) => {
    refuse(top(patch), msg);
  });

  it('refuses a body without HostConfig, and anything that is not an object', () => {
    const b = good();
    delete b.HostConfig;
    refuse(b, /HostConfig: is required/);
    refuse([], /body/);
    refuse(null, /body/);
    refuse('x', /body/);
  });

  it('refuses a missing, non-sandbox or doubled name and unknown query parameters', () => {
    refuse(good(), /name/, POLICY, new URLSearchParams());
    refuse(good(), /sandbox name/, POLICY, new URLSearchParams({ name: 'mergecrew-api' }));
    refuse(good(), /sandbox name/, POLICY, new URLSearchParams({ name: `${NAME}x` }));
    refuse(good(), /twice/, POLICY, new URLSearchParams(`name=${NAME}&name=${NAME}`));
    refuse(good(), /query parameter not allowed/, POLICY, q({ fromSrc: '-' }));
    refuse(good(), /;/, POLICY, new URLSearchParams(`name=${NAME};x=1`));
    refuse(good(), /platform/, POLICY, q({ platform: '../x' }));
  });

  it('without a configured runtime, accepts only the daemon default', () => {
    const policy = { ...POLICY, runtime: undefined };
    const b = good();
    delete b.HostConfig.Runtime;
    expect(() => checkContainerCreate(b, q(), policy)).not.toThrow();
    refuse(withHost({ Runtime: 'runc' }), /Runtime/, policy);
  });
});

describe('checkImagePull', () => {
  const pull = (params: string) => checkImagePull(new URLSearchParams(params), POLICY);

  it('allows the default registries, whatever the tag or digest, and forwards a canonical query', () => {
    expect(pull('fromImage=node&tag=22').toString()).toBe('fromImage=node&tag=22');
    expect(pull('fromImage=docker.io%2Flibrary%2Fnode&tag=22').get('fromImage')).toBe(
      'docker.io/library/node',
    );
    expect(
      pull(`fromImage=ghcr.io%2Fmergecrew%2Frunner-node&tag=sha256:${'a'.repeat(64)}`).get('tag'),
    ).toMatch(/^sha256:/);
    expect(pull('fromImage=node%3A22').get('fromImage')).toBe('node:22');
    expect(pull('fromImage=node&tag=22&platform=linux%2Famd64').get('platform')).toBe(
      'linux/amd64',
    );
  });

  it('allows the default image even outside the registries', () => {
    const policy = { ...POLICY, defaultImage: 'registry.example.com/team/sandbox:1' };
    expect(() =>
      checkImagePull(
        new URLSearchParams('fromImage=registry.example.com%2Fteam%2Fsandbox&tag=1'),
        policy,
      ),
    ).not.toThrow();
  });

  it.each([
    ['another registry', 'fromImage=evil.example.com%2Fx&tag=1', /allowed registry/],
    ['a registry with a port', 'fromImage=ghcr.io%3A443%2Fmergecrew%2Fx&tag=1', /allowed registry/],
    ['a Docker Hub user', 'fromImage=someone%2Ftool&tag=1', /allowed registry/],
    ['a lookalike prefix', 'fromImage=ghcr.io%2Fmergecrew-evil%2Fx&tag=1', /allowed registry/],
    ['an import (fromSrc)', 'fromSrc=-&repo=node', /query parameter not allowed/],
    [
      'an import from a URL',
      'fromSrc=http%3A%2F%2Fx%2Fa.tar&fromImage=node',
      /query parameter not allowed/,
    ],
    ['changes', 'fromImage=node&changes=USER%20root', /query parameter not allowed/],
    ['no image', 'tag=1', /fromImage: is required/],
    ['two images', 'fromImage=node&fromImage=evil.example.com%2Fx', /twice/],
    ['a semicolon', 'fromImage=node;fromImage=evil.example.com/x', /;/],
    ['a tag with a reference in it', 'fromImage=node&tag=22%40sha256%3Aabc', /tag/],
    ['an image id', `fromImage=sha256%3A${'a'.repeat(64)}`, /image ids|invalid image/],
  ])('refuses %s', (_label, params, msg) => {
    expect(() => pull(params)).toThrow(PolicyError);
    expect(() => pull(params)).toThrow(msg);
  });

  it('allows any registry when RUNNER_SANDBOX_IMAGE_REGISTRIES is *', () => {
    const policy = policyFromEnv({ RUNNER_SANDBOX_IMAGE_REGISTRIES: '*' });
    expect(() =>
      checkImagePull(new URLSearchParams('fromImage=registry.example.com%2Fx&tag=1'), policy),
    ).not.toThrow();
  });
});

describe('policyFromEnv', () => {
  it('shares its defaults with the sandbox driver', () => {
    const p = policyFromEnv({});
    expect(p.sandboxUser).toBe('1001:1001');
    expect(p.bindRoots).toEqual(['/var/mergecrew/work', '/var/mergecrew/cache']);
    expect(p.networks).toEqual(['none']);
    expect(p.runtime).toBeUndefined();
    expect(p.defaultImage).toBe('node:26-bookworm-slim');
    expect(p.imagePrefixes).toEqual(['docker.io/library/', 'ghcr.io/mergecrew/']);
    expect(p.maxNanoCpus).toBe(2e9);
    expect(p.maxMemoryBytes).toBe(2 * 1024 ** 3);
    expect(p.maxPids).toBe(1024);
  });

  it('reads the runner variables', () => {
    const p = policyFromEnv({
      DOCKER_POLICY_SANDBOX_USER: '10003:10003',
      RUNNER_EGRESS_NETWORK: 'mergecrew-egress',
      RUNNER_SANDBOX_NETWORK: 'mergecrew-sandbox',
      RUNNER_OCI_RUNTIME: 'runsc',
      RUNNER_SANDBOX_MAX_CPU: '1.5',
      RUNNER_SANDBOX_MAX_MEMORY: '4Gi',
      RUNNER_SANDBOX_MAX_PIDS: '256',
      RUNNER_SANDBOX_IMAGE_REGISTRIES: 'registry.example.com',
    });
    expect(p).toMatchObject({
      sandboxUser: '10003:10003',
      networks: ['none', 'mergecrew-sandbox', 'mergecrew-egress'],
      runtime: 'runsc',
      maxNanoCpus: 1.5e9,
      maxMemoryBytes: 4 * 1024 ** 3,
      maxPids: 256,
      imagePrefixes: ['registry.example.com/'],
    });
  });

  it.each([
    [{ DOCKER_POLICY_SANDBOX_USER: '0:0' }, /non-root/],
    [{ DOCKER_POLICY_SANDBOX_USER: 'root' }, /non-root/],
    [{ RUNNER_SANDBOX_MAX_CPU: 'lots' }, /RUNNER_SANDBOX_MAX_CPU/],
    [{ RUNNER_SANDBOX_MAX_PIDS: '4' }, /RUNNER_SANDBOX_MAX_PIDS/],
    [{ RUNNER_SANDBOX_IMAGE_REGISTRIES: ',' }, /at least one registry/],
    [{ RUNNER_WORKSPACE_ROOT: 'relative' }, /absolute/],
    [{ RUNNER_CACHE_ROOT: '/' }, /absolute paths other than/],
  ])('refuses %j', (env, msg) => {
    expect(() => policyFromEnv(env)).toThrow(msg);
  });
});
