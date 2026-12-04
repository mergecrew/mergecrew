/**
 * What a sandbox container create and an image pull may ask the Docker
 * daemon for. Pure functions over the parsed request; the HTTP side is
 * in proxy.ts.
 *
 * Container create (`POST /containers/create`): the JSON body is checked
 * field by field against an explicit allowlist. Every field the Docker
 * API defines is listed below with the values a sandbox may use; most
 * may only hold their default (null, false, 0, "", [] or {}). A field
 * this file doesn't know may be present only with a null / false / 0 /
 * "" value, the same as leaving it out. Keys are compared exactly: the
 * daemon matches JSON keys case-insensitively, so a key that differs
 * from a known field only by case is refused.
 *
 * Image pull (`POST /images/create`): only `fromImage`, `tag` and
 * `platform` are accepted, and the image must come from an allowed
 * registry (RUNNER_SANDBOX_IMAGE_REGISTRIES, or be RUNNER_DEFAULT_IMAGE),
 * resolved the way the sandbox driver resolves it.
 */
import { isIP } from 'node:net';
import path from 'node:path';
import {
  SANDBOX_NAME_PATTERN,
  imageAllowed,
  imageRepository,
  isInsideRoot,
  isValidImageRef,
  qualifyImageRef,
} from '@mergecrew/sandbox-driver/policy';

export interface CreatePolicy {
  /** `uid:gid` every sandbox runs as (the runner's own ids). */
  sandboxUser: string;
  /** Host directories a bind-mount source must be inside. */
  bindRoots: string[];
  /** Values accepted for HostConfig.NetworkMode. */
  networks: string[];
  /** Required OCI runtime; undefined = the daemon's default only. */
  runtime?: string;
  /** Image a sandbox may use whatever its registry (RUNNER_DEFAULT_IMAGE). */
  defaultImage: string;
  /** Qualified registry / repository prefixes; null = any registry. */
  imagePrefixes: string[] | null;
  /** Ceilings. */
  maxNanoCpus: number;
  maxMemoryBytes: number;
  maxPids: number;
  maxShmBytes: number;
  maxTmpfsBytes: number;
  maxNofile: number;
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
type Check = (v: Json | undefined, field: string, ctx: Ctx) => void;

interface Ctx {
  policy: CreatePolicy;
  hostConfig: Obj;
}

function fail(field: string, why: string): never {
  throw new PolicyError(`${field}: ${why}`);
}

function isObj(v: Json | undefined): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function describe(v: Json | undefined): string {
  const s = JSON.stringify(v);
  return s === undefined ? 'undefined' : s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

// --- value checks --------------------------------------------------------

/** The field's zero value, as the Docker CLI sends it or leaves it out. */
const isDefault = (v: Json | undefined): boolean =>
  v === undefined ||
  v === null ||
  v === false ||
  v === 0 ||
  v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (isObj(v) && Object.keys(v).length === 0);

/** Only the default (zero) value. */
const unset: Check = (v, field) => {
  if (!isDefault(v)) fail(field, `not allowed (got ${describe(v)})`);
};

/** Absent or null only: an empty list here would mean something else. */
const absent: Check = (v, field) => {
  if (v !== undefined && v !== null) fail(field, `not allowed (got ${describe(v)})`);
};

const oneOf =
  (...allowed: Array<string | number | boolean | null>): Check =>
  (v, field) => {
    if (v === undefined) return;
    if (!allowed.includes(v as string | number | boolean | null)) {
      fail(
        field,
        `must be one of ${allowed.map((a) => JSON.stringify(a)).join(', ')}, got ${describe(v)}`,
      );
    }
  };

const bool: Check = (v, field) => {
  if (v !== undefined && v !== null && typeof v !== 'boolean') fail(field, 'must be a boolean');
};

const MAX_STRING = 32 * 1024;

const stringList =
  (maxItems: number, each?: (s: string, field: string) => void): Check =>
  (v, field) => {
    if (v === undefined || v === null) return;
    if (!Array.isArray(v)) fail(field, 'must be a list of strings');
    if (v.length > maxItems) fail(field, `at most ${maxItems} entries`);
    v.forEach((s, i) => {
      if (typeof s !== 'string' || s.length > MAX_STRING)
        fail(`${field}[${i}]`, 'must be a string');
      each?.(s, `${field}[${i}]`);
    });
  };

/** Docker's StrSlice: a string or a list of strings. */
const command: Check = (v, field, ctx) => {
  if (typeof v === 'string') {
    if (v.length > MAX_STRING) fail(field, 'too long');
    return;
  }
  stringList(4096)(v, field, ctx);
};

const stringMap =
  (maxItems: number, each?: (k: string, s: string, field: string) => void): Check =>
  (v, field) => {
    if (v === undefined || v === null) return;
    if (!isObj(v)) fail(field, 'must be an object of strings');
    const entries = Object.entries(v);
    if (entries.length > maxItems) fail(field, `at most ${maxItems} entries`);
    for (const [k, s] of entries) {
      if (typeof s !== 'string' || s.length > MAX_STRING || k.length > 1024) {
        fail(`${field}.${k}`, 'must be a string');
      }
      each?.(k, s, `${field}.${k}`);
    }
  };

const intRange =
  (min: number, max: number, opts: { required?: boolean } = {}): Check =>
  (v, field) => {
    if (v === undefined || v === null) {
      if (opts.required) fail(field, `is required (${min}..${max})`);
      return;
    }
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
      fail(field, `must be an integer in ${min}..${max}, got ${describe(v)}`);
    }
  };

/** An absolute, normalised container path other than `/`. */
function containerPath(p: string, field: string): void {
  if (!p.startsWith('/') || p === '/' || p.includes('\0')) {
    fail(field, `must be an absolute path other than /, got ${describe(p)}`);
  }
  const trimmed = p.replace(/\/+$/, '');
  if (path.posix.normalize(trimmed) !== trimmed || p.split('/').includes('..')) {
    fail(field, `must be a normalised path, got ${describe(p)}`);
  }
}

// --- Config (top level of the create body) ------------------------------

const CONFIG: Record<string, Check> = {
  Hostname: unset,
  Domainname: unset,
  User: (v, field, { policy }) => {
    if (v !== policy.sandboxUser) {
      fail(field, `must be ${JSON.stringify(policy.sandboxUser)}, got ${describe(v)}`);
    }
  },
  AttachStdin: bool,
  AttachStdout: bool,
  AttachStderr: bool,
  ExposedPorts: unset,
  Tty: bool,
  OpenStdin: bool,
  StdinOnce: bool,
  Env: stringList(1024, (s, field) => {
    if (!/^[^=\0]+(=|$)/.test(s) || s.includes('\0')) fail(field, 'must be NAME=value');
  }),
  Cmd: command,
  Healthcheck: absent,
  ArgsEscaped: oneOf(false, null),
  Image: (v, field, { policy }) => {
    if (typeof v !== 'string') fail(field, 'is required');
    assertImage(v, policy, field);
  },
  Volumes: unset,
  WorkingDir: (v, field) => {
    if (v === undefined || v === null || v === '') return;
    if (typeof v !== 'string') fail(field, 'must be a string');
    containerPath(v, field);
  },
  Entrypoint: command,
  NetworkDisabled: bool,
  MacAddress: unset,
  OnBuild: unset,
  Labels: stringMap(64),
  StopSignal: (v, field) => {
    if (v === undefined || v === null || v === '') return;
    if (typeof v !== 'string' || !/^(SIG)?[A-Z0-9+-]{1,16}$|^[0-9]{1,2}$/.test(v)) {
      fail(field, `unexpected signal ${describe(v)}`);
    }
  },
  StopTimeout: intRange(0, 3600),
  Shell: unset,
  HostConfig: () => undefined, // checked separately
  // The Docker CLI sends `{"EndpointsConfig": {}}`: no static
  // addresses, aliases or driver options on the sandbox's network.
  NetworkingConfig: (v, field, ctx) => {
    if (v === undefined || v === null) return;
    if (!isObj(v)) fail(field, 'must be an object');
    for (const [k, inner] of Object.entries(v)) {
      if (k !== 'EndpointsConfig') fail(`${field}.${k}`, 'not allowed');
      unset(inner, `${field}.${k}`, ctx);
    }
  },
};

// --- HostConfig ----------------------------------------------------------

const BIND_MODES = new Set(['ro', 'rw']);

const binds: Check = (v, field, ctx) => {
  const { policy } = ctx;
  stringList(16)(v, field, ctx);
  for (const [i, spec] of ((v as string[] | null | undefined) ?? []).entries()) {
    const f = `${field}[${i}]`;
    const parts = spec.split(':');
    if (parts.length < 2 || parts.length > 3)
      fail(f, `expected source:target[:ro|rw], got ${describe(spec)}`);
    const [src, dst, mode] = parts as [string, string, string | undefined];
    if (!src.startsWith('/')) fail(f, `source must be an absolute host path, got ${describe(src)}`);
    const trimmed = /^\/+$/.test(src) ? '/' : src.replace(/\/+$/, '');
    if (src.split('/').includes('..') || path.posix.normalize(trimmed) !== trimmed) {
      fail(f, `source must be a normalised path, got ${describe(src)}`);
    }
    // Below a root, never the root itself: a sandbox mounts its own run's
    // workspace or a project's cache directory, not the whole tree.
    if (
      !policy.bindRoots.some(
        (root) => root !== '/' && trimmed !== root && isInsideRoot(trimmed, root),
      )
    ) {
      fail(f, `source ${describe(src)} is not below ${policy.bindRoots.join(' or ')}`);
    }
    containerPath(dst, f);
    if (mode !== undefined && !BIND_MODES.has(mode))
      fail(f, `mode must be ro or rw, got ${describe(mode)}`);
  }
};

const TMPFS_OPTION =
  /^(rw|ro|noexec|exec|nosuid|nodev|size=[0-9]{1,15}[kmg]?|mode=[0-7]{3,4}|uid=[0-9]{1,10}|gid=[0-9]{1,10})$/;

function sizeBytes(s: string): number {
  const m = /^size=([0-9]+)([kmg]?)$/.exec(s)!;
  const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2] as '' | 'k' | 'm' | 'g'];
  return Number(m[1]) * unit;
}

const tmpfs: Check = (v, field, ctx) => {
  const { policy } = ctx;
  stringMap(8, (target, options, f) => {
    containerPath(target, f);
    const opts = options.split(',');
    let size: number | undefined;
    for (const o of opts) {
      if (!TMPFS_OPTION.test(o)) fail(f, `option not allowed: ${describe(o)}`);
      if (o.startsWith('size=')) size = sizeBytes(o);
    }
    if (size === undefined || size <= 0 || size > policy.maxTmpfsBytes) {
      fail(f, `needs size= of at most ${policy.maxTmpfsBytes} bytes`);
    }
  })(v, field, ctx);
};

const ulimits: Check = (v, field, ctx) => {
  const { policy } = ctx;
  if (v === undefined || v === null) return;
  if (!Array.isArray(v) || v.length > 4) fail(field, 'must be a short list');
  v.forEach((u, i) => {
    const f = `${field}[${i}]`;
    if (!isObj(u)) fail(f, 'must be an object');
    for (const k of Object.keys(u)) {
      if (k !== 'Name' && k !== 'Soft' && k !== 'Hard') fail(`${f}.${k}`, 'not allowed');
    }
    if (u.Name !== 'nofile') fail(`${f}.Name`, `only nofile may be set, got ${describe(u.Name)}`);
    intRange(0, policy.maxNofile, { required: true })(u.Hard, `${f}.Hard`, ctx);
    intRange(0, policy.maxNofile, { required: true })(u.Soft, `${f}.Soft`, ctx);
    if ((u.Soft as number) > (u.Hard as number)) fail(f, 'Soft must not exceed Hard');
  });
};

const NO_NEW_PRIVILEGES = new Set([
  'no-new-privileges',
  'no-new-privileges:true',
  'no-new-privileges=true',
]);

const HOST_CONFIG: Record<string, Check> = {
  Binds: binds,
  ContainerIDFile: unset,
  // The daemon's default log driver only.
  LogConfig: (v, field, ctx) => {
    if (v === undefined || v === null) return;
    if (!isObj(v)) fail(field, 'must be an object');
    for (const [k, inner] of Object.entries(v)) {
      if (k !== 'Type' && k !== 'Config') fail(`${field}.${k}`, 'not allowed');
      unset(inner, `${field}.${k}`, ctx);
    }
  },
  NetworkMode: (v, field, { policy }) => {
    if (typeof v !== 'string' || !policy.networks.includes(v)) {
      fail(field, `must be one of ${policy.networks.join(', ')}, got ${describe(v)}`);
    }
  },
  PortBindings: unset,
  RestartPolicy: (v, field, ctx) => {
    if (v === undefined || v === null) return;
    if (!isObj(v)) fail(field, 'must be an object');
    for (const [k, inner] of Object.entries(v)) {
      if (k === 'Name') oneOf('', 'no')(inner, `${field}.Name`, ctx);
      else if (k === 'MaximumRetryCount') unset(inner, `${field}.${k}`, ctx);
      else fail(`${field}.${k}`, 'not allowed');
    }
  },
  AutoRemove: bool,
  VolumeDriver: unset,
  VolumesFrom: unset,
  ConsoleSize: (v, field, ctx) => {
    if (v === undefined || v === null) return;
    if (!Array.isArray(v) || v.length !== 2) fail(field, 'must be [height, width]');
    v.forEach((n, i) => intRange(0, 10_000)(n, `${field}[${i}]`, ctx));
  },
  Annotations: unset,
  CapAdd: unset,
  CapDrop: (v, field, ctx) => {
    stringList(64, (s, f) => {
      if (!/^[A-Za-z_]{1,64}$/.test(s)) fail(f, `unexpected capability ${describe(s)}`);
    })(v, field, ctx);
    if (!Array.isArray(v) || !v.some((c) => typeof c === 'string' && c.toUpperCase() === 'ALL')) {
      fail(field, 'must include ALL');
    }
  },
  CgroupnsMode: oneOf('', 'private'),
  Dns: stringList(4, (s, f) => {
    if (isIP(s) === 0) fail(f, `must be an IP address, got ${describe(s)}`);
  }),
  DnsOptions: unset,
  DnsSearch: unset,
  ExtraHosts: unset,
  GroupAdd: unset,
  IpcMode: oneOf('', 'private', 'none'),
  Cgroup: unset,
  Links: unset,
  OomScoreAdj: unset,
  PidMode: unset,
  Privileged: oneOf(false, null),
  PublishAllPorts: oneOf(false, null),
  ReadonlyRootfs: (v, field) => {
    if (v !== true) fail(field, 'must be true');
  },
  SecurityOpt: (v, field, ctx) => {
    stringList(8, (s, f) => {
      if (!NO_NEW_PRIVILEGES.has(s)) fail(f, `security option not allowed: ${describe(s)}`);
    })(v, field, ctx);
    if (!Array.isArray(v) || v.length === 0) fail(field, 'must include no-new-privileges');
  },
  StorageOpt: unset,
  Tmpfs: tmpfs,
  UTSMode: unset,
  UsernsMode: unset,
  ShmSize: (v, field, ctx) => intRange(0, ctx.policy.maxShmBytes)(v, field, ctx),
  Sysctls: unset,
  Runtime: (v, field, { policy }) => {
    const want = policy.runtime ?? '';
    const got = v === undefined || v === null ? '' : v;
    if (got !== want) fail(field, `must be ${JSON.stringify(want)}, got ${describe(v)}`);
  },
  Isolation: oneOf('', 'default'),
  // Resources (inlined into HostConfig by the API).
  CpuShares: unset,
  Memory: (v, field, ctx) =>
    intRange(1, ctx.policy.maxMemoryBytes, { required: true })(v, field, ctx),
  NanoCpus: (v, field, ctx) =>
    intRange(1, ctx.policy.maxNanoCpus, { required: true })(v, field, ctx),
  CgroupParent: unset,
  BlkioWeight: unset,
  BlkioWeightDevice: unset,
  BlkioDeviceReadBps: unset,
  BlkioDeviceWriteBps: unset,
  BlkioDeviceReadIOps: unset,
  BlkioDeviceWriteIOps: unset,
  CpuPeriod: unset,
  CpuQuota: unset,
  CpuRealtimePeriod: unset,
  CpuRealtimeRuntime: unset,
  CpusetCpus: unset,
  CpusetMems: unset,
  Devices: unset,
  DeviceCgroupRules: unset,
  DeviceRequests: unset,
  KernelMemory: unset,
  KernelMemoryTCP: unset,
  MemoryReservation: unset,
  MemorySwap: (v, field, { hostConfig }) => {
    if (v === undefined || v === null || v === 0) return;
    const mem = hostConfig.Memory as number;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < mem || v > 2 * mem) {
      fail(field, `must be 0 or between Memory and twice Memory, got ${describe(v)}`);
    }
  },
  MemorySwappiness: intRange(-1, 100),
  OomKillDisable: oneOf(false, null),
  PidsLimit: (v, field, ctx) => intRange(1, ctx.policy.maxPids, { required: true })(v, field, ctx),
  Ulimits: ulimits,
  CpuCount: unset,
  CpuPercent: unset,
  IOMaximumIOps: unset,
  IOMaximumBandwidth: unset,
  Mounts: unset,
  MaskedPaths: absent,
  ReadonlyPaths: absent,
  Init: bool,
};

/**
 * Check every key of `obj` against `known`. Keys must match exactly; an
 * unknown key is allowed only with a zero value and only when it doesn't
 * fold onto a known key (the daemon's JSON decoder ignores case).
 */
function checkObject(
  obj: Obj,
  known: Record<string, Check>,
  prefix: string,
  ctx: Ctx,
  required: string[],
): void {
  const folded = new Map(Object.keys(known).map((k) => [k.toLowerCase(), k]));
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) known[key]!(undefined, `${prefix}${key}`, ctx);
  }
  for (const [key, v] of Object.entries(obj)) {
    const field = `${prefix}${key}`;
    if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) fail(field, 'unexpected key');
    const check = Object.hasOwn(known, key) ? known[key] : undefined;
    if (check) {
      check(v, field, ctx);
      continue;
    }
    if (folded.has(key.toLowerCase())) {
      fail(field, `unexpected key (did you mean ${folded.get(key.toLowerCase())}?)`);
    }
    const scalarDefault = v === null || v === false || v === 0 || v === '';
    if (!scalarDefault) fail(field, `unknown field with a non-default value (${describe(v)})`);
  }
}

/** Throws PolicyError unless `ref` is a plain reference from an allowed registry. */
export function assertImage(ref: string, policy: CreatePolicy, field = 'image'): void {
  if (!isValidImageRef(ref)) fail(field, `invalid image reference ${describe(ref)}`);
  // An image id (or id prefix) would select any image already on the host.
  if (/^(sha256:)?[a-f0-9]{4,64}$/.test(ref))
    fail(field, 'image ids are not allowed, use a reference');
  if (isDefaultImage(ref, policy)) return;
  if (!imageAllowed(ref, policy.imagePrefixes)) {
    fail(
      field,
      `image ${describe(ref)} is not from an allowed registry (RUNNER_SANDBOX_IMAGE_REGISTRIES)`,
    );
  }
}

function isDefaultImage(ref: string, policy: CreatePolicy): boolean {
  if (!isValidImageRef(policy.defaultImage)) return false;
  return (
    imageRepository(qualifyImageRef(ref)) === imageRepository(qualifyImageRef(policy.defaultImage))
  );
}

/**
 * Validate a container create. `body` is the parsed JSON body, `query`
 * the request's query parameters. Returns what to forward: the validated
 * object and a canonical query, so the daemon sees exactly what was
 * checked.
 */
export function checkContainerCreate(
  body: unknown,
  query: URLSearchParams,
  policy: CreatePolicy,
): { body: Obj; query: URLSearchParams } {
  checkQuery(query, { name: true, platform: false });
  const name = query.get('name') ?? '';
  if (!SANDBOX_NAME_PATTERN.test(name)) {
    fail('name', `must be a sandbox name (mergecrew-<run uuid>-<8 hex>), got ${describe(name)}`);
  }
  const platform = query.get('platform');
  if (platform && !/^[a-z0-9_]+\/[a-z0-9_]+(\/[a-z0-9_]+)?$/.test(platform)) {
    fail('platform', `unexpected platform ${describe(platform)}`);
  }
  if (!isObj(body as Json)) fail('body', 'must be a JSON object');
  const obj = body as Obj;
  const hostConfig = obj.HostConfig;
  if (!isObj(hostConfig)) fail('HostConfig', 'is required');
  const ctx: Ctx = { policy, hostConfig };
  checkObject(obj, CONFIG, '', ctx, ['User', 'Image']);
  checkObject(hostConfig, HOST_CONFIG, 'HostConfig.', ctx, [
    'NetworkMode',
    'ReadonlyRootfs',
    'CapDrop',
    'SecurityOpt',
    'Memory',
    'NanoCpus',
    'PidsLimit',
    'Runtime',
  ]);
  const out = new URLSearchParams({ name });
  if (platform) out.set('platform', platform);
  return { body: obj, query: out };
}

/** Validate an image pull's query; returns the canonical query to forward. */
export function checkImagePull(query: URLSearchParams, policy: CreatePolicy): URLSearchParams {
  checkQuery(query, { fromImage: true, tag: false, platform: false });
  const fromImage = query.get('fromImage') ?? '';
  const tag = query.get('tag') ?? '';
  if (fromImage === '') fail('fromImage', 'is required');
  if (tag !== '' && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$|^sha256:[a-f0-9]{64}$/.test(tag)) {
    fail('tag', `unexpected tag ${describe(tag)}`);
  }
  const ref =
    tag === ''
      ? fromImage
      : tag.startsWith('sha256:')
        ? `${fromImage}@${tag}`
        : `${fromImage}:${tag}`;
  assertImage(ref, policy, 'fromImage');
  const platform = query.get('platform');
  if (platform && !/^[a-z0-9_]+\/[a-z0-9_]+(\/[a-z0-9_]+)?$/.test(platform)) {
    fail('platform', `unexpected platform ${describe(platform)}`);
  }
  const out = new URLSearchParams({ fromImage });
  if (tag !== '') out.set('tag', tag);
  if (platform) out.set('platform', platform);
  return out;
}

/**
 * Only the listed parameters, each at most once. `true` marks a required
 * one. Semicolons are refused: the daemon's query parser treats them
 * differently from ours.
 */
function checkQuery(query: URLSearchParams, allowed: Record<string, boolean>): void {
  const seen = new Set<string>();
  for (const [k, v] of query) {
    if (!Object.hasOwn(allowed, k)) fail(k, 'query parameter not allowed');
    if (seen.has(k)) fail(k, 'query parameter given twice');
    if (k.includes(';') || v.includes(';')) fail(k, 'unexpected ;');
    seen.add(k);
  }
  for (const [k, required] of Object.entries(allowed)) {
    if (required && !seen.has(k)) fail(k, 'is required');
  }
}
