import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LocalTranscriptStore,
  S3TranscriptStore,
  transcriptReaderFromEnv,
  transcriptStoreFromEnv,
} from '../src/index.js';

describe('LocalTranscriptStore', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'transcripts-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes JSON to disk and returns a file:// URL', async () => {
    const store = new LocalTranscriptStore(dir);
    const url = await store.put('runs/abc/step-1.json', { messages: [{ role: 'user', content: 'hi' }] });
    expect(url).toMatch(/^file:\/\//);
    const path = url.replace(/^file:\/\//, '');
    const body = JSON.parse(readFileSync(path, 'utf8'));
    expect(body.messages[0].content).toBe('hi');
  });

  it('creates intermediate directories', async () => {
    const store = new LocalTranscriptStore(dir);
    const url = await store.put('a/b/c/d/transcript.json', { ok: true });
    expect(url).toContain('/a/b/c/d/transcript.json');
  });
});

describe('transcriptStoreFromEnv', () => {
  const orig = { ...process.env };
  afterEach(() => {
    process.env = { ...orig };
  });

  it('returns null when neither bucket nor local-dir is set', () => {
    delete process.env.TRANSCRIPT_S3_BUCKET;
    delete process.env.TRANSCRIPT_LOCAL_DIR;
    expect(transcriptStoreFromEnv()).toBeNull();
  });

  it('prefers S3 when both are set', () => {
    process.env.TRANSCRIPT_S3_BUCKET = 'a-bucket';
    process.env.TRANSCRIPT_LOCAL_DIR = '/tmp/foo';
    const s = transcriptStoreFromEnv();
    expect(s?.constructor.name).toBe('S3TranscriptStore');
  });

  it('falls back to local when only local is set', () => {
    delete process.env.TRANSCRIPT_S3_BUCKET;
    process.env.TRANSCRIPT_LOCAL_DIR = '/tmp/foo';
    const s = transcriptStoreFromEnv();
    expect(s?.constructor.name).toBe('LocalTranscriptStore');
  });
});

describe('LocalTranscriptStore.get', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'transcripts-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads back what put wrote', async () => {
    const store = new LocalTranscriptStore(dir);
    const url = await store.put('runs/r1/steps/s1-1.json', {
      messages: [{ type: 'ai', content: 'done' }],
    });
    expect(await store.get(url)).toEqual({ messages: [{ type: 'ai', content: 'done' }] });
  });

  it('returns null for a missing file', async () => {
    const store = new LocalTranscriptStore(dir);
    expect(await store.get(`file://${join(dir, 'nope.json')}`)).toBeNull();
  });

  it('refuses paths outside its directory and other schemes', async () => {
    const store = new LocalTranscriptStore(dir);
    expect(await store.get('file:///etc/passwd')).toBeNull();
    expect(await store.get(`file://${dir}/../outside.json`)).toBeNull();
    expect(await store.get('s3://bucket/key.json')).toBeNull();
  });

  it('returns null when the file is larger than maxBytes', async () => {
    const store = new LocalTranscriptStore(dir);
    const url = await store.put('big.json', { text: 'x'.repeat(2_000) });
    expect(await store.get(url, { maxBytes: 100 })).toBeNull();
  });
});

describe('S3TranscriptStore.get', () => {
  it('refuses URLs outside its bucket without calling S3', async () => {
    const store = new S3TranscriptStore('mine', { endpoint: 'http://127.0.0.1:1' });
    expect(await store.get('s3://theirs/runs/r1/steps/s1-1.json')).toBeNull();
    expect(await store.get('file:///tmp/x.json')).toBeNull();
    expect(await store.get('s3://mine/../x.json')).toBeNull();
  });
});

describe('transcriptReaderFromEnv', () => {
  const orig = { ...process.env };
  afterEach(() => {
    process.env = { ...orig };
  });

  it('returns null when nothing is configured', () => {
    delete process.env.TRANSCRIPT_S3_BUCKET;
    delete process.env.TRANSCRIPT_LOCAL_DIR;
    expect(transcriptReaderFromEnv()).toBeNull();
  });

  it('reads from the local directory when only that is set', () => {
    delete process.env.TRANSCRIPT_S3_BUCKET;
    process.env.TRANSCRIPT_LOCAL_DIR = '/tmp/foo';
    expect(transcriptReaderFromEnv()?.constructor.name).toBe('LocalTranscriptStore');
  });
});
