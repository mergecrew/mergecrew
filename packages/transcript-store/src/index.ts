import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface TranscriptStore {
  /**
   * Persist a JSON-serializable transcript. Returns a scheme-prefixed
   * location (`s3://...`, `file://...`) suitable for stamping on
   * AgentStep.transcriptUrl. Throws on real failures (network, fs);
   * the runner wraps the call so a single bad write doesn't kill a step.
   */
  put(key: string, value: unknown): Promise<string>;
}

/** Largest transcript `get` loads by default, in bytes. */
export const DEFAULT_MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024;

export interface TranscriptReader {
  /**
   * Load a transcript this store wrote, by the URL `put` returned.
   * Returns null when the URL points outside this store (another bucket
   * or directory, another scheme), the object is missing, or it is
   * larger than `maxBytes`. Throws only on real failures (network, bad
   * JSON).
   */
  get(url: string, opts?: { maxBytes?: number }): Promise<unknown | null>;
}

function isMissing(err: unknown): boolean {
  const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } } | null;
  return (
    e?.name === 'NoSuchKey' ||
    e?.name === 'NotFound' ||
    e?.code === 'ENOENT' ||
    e?.$metadata?.httpStatusCode === 404
  );
}

/**
 * S3-backed transcript store. Honors `S3_ENDPOINT_URL` so MinIO and
 * LocalStack work without further config. `forcePathStyle` is required
 * for those.
 */
export class S3TranscriptStore implements TranscriptStore, TranscriptReader {
  private client: S3Client;
  constructor(
    private bucket: string,
    opts: { region?: string; endpoint?: string } = {},
  ) {
    this.client = new S3Client({
      region: opts.region ?? process.env.AWS_REGION ?? 'us-east-1',
      ...(opts.endpoint
        ? { endpoint: opts.endpoint, forcePathStyle: true }
        : process.env.S3_ENDPOINT_URL
          ? { endpoint: process.env.S3_ENDPOINT_URL, forcePathStyle: true }
          : {}),
    });
  }

  async put(key: string, value: unknown): Promise<string> {
    const body = JSON.stringify(value);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: 'application/json',
      }),
    );
    return `s3://${this.bucket}/${key}`;
  }

  async get(url: string, opts: { maxBytes?: number } = {}): Promise<unknown | null> {
    // Only objects in this store's bucket.
    const prefix = `s3://${this.bucket}/`;
    if (!url.startsWith(prefix)) return null;
    const key = url.slice(prefix.length);
    if (!key || key.split('/').some((seg) => seg === '..' || seg === '.')) return null;
    const max = opts.maxBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES;
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (typeof res.ContentLength === 'number' && res.ContentLength > max) {
        await res.Body?.transformToString().catch(() => undefined);
        return null;
      }
      const body = await res.Body?.transformToString('utf8');
      if (body === undefined || body.length > max) return null;
      return JSON.parse(body);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }
}

/**
 * Filesystem fallback. Written under `dir`; the returned URL is
 * `file://<absolute path>`.
 */
export class LocalTranscriptStore implements TranscriptStore, TranscriptReader {
  constructor(private dir: string) {}

  private root(): string {
    return isAbsolute(this.dir) ? this.dir : resolve(process.cwd(), this.dir);
  }

  async put(key: string, value: unknown): Promise<string> {
    const path = resolve(this.root(), key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), 'utf8');
    return `file://${path}`;
  }

  async get(url: string, opts: { maxBytes?: number } = {}): Promise<unknown | null> {
    if (!url.startsWith('file://')) return null;
    let path: string;
    try {
      // `put` returns `file://` + the raw path; read that back as is, and
      // decode properly encoded URLs.
      path = url.includes('%') ? fileURLToPath(url) : url.slice('file://'.length);
    } catch {
      return null;
    }
    // Only files under this store's directory.
    const rel = relative(this.root(), resolve(path));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    const max = opts.maxBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES;
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > max) return null;
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }
}

/**
 * Pick the right store from environment variables. Order:
 *   1. TRANSCRIPT_S3_BUCKET → S3 (works against AWS, MinIO, LocalStack
 *      via S3_ENDPOINT_URL)
 *   2. TRANSCRIPT_LOCAL_DIR → filesystem
 *   3. neither → null (caller skips persistence)
 */
export function transcriptStoreFromEnv(): TranscriptStore | null {
  return storeFromEnv();
}

/**
 * The reader for the store `transcriptStoreFromEnv` writes to: same
 * variables, same order. Null when neither is set.
 */
export function transcriptReaderFromEnv(): TranscriptReader | null {
  return storeFromEnv();
}

function storeFromEnv(): (TranscriptStore & TranscriptReader) | null {
  const bucket = process.env.TRANSCRIPT_S3_BUCKET;
  if (bucket) return new S3TranscriptStore(bucket);
  const localDir = process.env.TRANSCRIPT_LOCAL_DIR;
  if (localDir) return new LocalTranscriptStore(localDir);
  return null;
}
