import { describe, expect, it } from 'vitest';

import { classifyOrphan, parseInspectOutput, type InspectedContainer } from '../src/orphan-sweep.js';
import { inspect2010, inspectCurrent, ZERO_TIME, type FixtureContainer } from './fixtures/docker-inspect.js';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const LABELS = { 'mergecrew.runId': 'run-1' };

const base: InspectedContainer = {
  id: 'a'.repeat(64),
  name: 'mergecrew-run-1-aaaa1111',
  status: 'exited',
  running: false,
  labels: LABELS,
  finishedAt: NOW - 2 * HOUR,
  createdAt: NOW - 3 * HOUR,
};

describe('parseInspectOutput', () => {
  const fixture: FixtureContainer = {
    id: 'b'.repeat(64),
    name: 'mergecrew-run-2-bbbb2222',
    status: 'exited',
    created: '2026-06-01T09:00:00.123456789Z',
    finishedAt: '2026-06-01T10:00:00.5Z',
    labels: LABELS,
  };

  it.each([
    ['Docker 20.10', inspect2010],
    ['current Docker', inspectCurrent],
  ])('reads the fields the sweep needs from %s output', (_label, render) => {
    const [c] = parseInspectOutput(render([fixture]))!;
    expect(c).toEqual({
      id: fixture.id,
      name: 'mergecrew-run-2-bbbb2222',
      status: 'exited',
      running: false,
      labels: LABELS,
      finishedAt: Date.parse('2026-06-01T10:00:00.5Z'),
      createdAt: Date.parse('2026-06-01T09:00:00.123Z'),
    });
  });

  it('treats the zero time as unset', () => {
    const [c] = parseInspectOutput(inspect2010([{ ...fixture, status: 'created', finishedAt: ZERO_TIME }]))!;
    expect(c!.finishedAt).toBeNull();
  });

  it('marks paused / restarting containers as running', () => {
    const out = parseInspectOutput(
      inspectCurrent([
        { ...fixture, status: 'paused' },
        { ...fixture, status: 'restarting' },
      ]),
    )!;
    expect(out.map((c) => c.running)).toEqual([true, true]);
  });

  it('tolerates null labels and missing sections', () => {
    const out = parseInspectOutput(JSON.stringify([{ Id: 'x', Name: '/mergecrew-x', Config: { Labels: null } }]))!;
    expect(out[0]).toMatchObject({ id: 'x', name: 'mergecrew-x', status: '', labels: {}, finishedAt: null });
  });

  it('returns null for non-JSON or non-array output', () => {
    expect(parseInspectOutput('')).toBeNull();
    expect(parseInspectOutput('Error: No such object')).toBeNull();
    expect(parseInspectOutput('{"Id":"x"}')).toBeNull();
  });
});

describe('classifyOrphan', () => {
  it('removes exited / dead sandbox containers past the grace period', () => {
    expect(classifyOrphan(base, NOW, HOUR)).toEqual({ kind: 'remove', ageMs: 2 * HOUR });
    expect(classifyOrphan({ ...base, status: 'dead' }, NOW, HOUR).kind).toBe('remove');
  });

  it('keeps recently finished containers', () => {
    expect(classifyOrphan({ ...base, finishedAt: NOW - 10 * 60 * 1000 }, NOW, HOUR)).toEqual({ kind: 'recent' });
  });

  it('never touches running, paused or restarting containers', () => {
    expect(classifyOrphan({ ...base, status: 'running', running: true }, NOW, HOUR)).toEqual({
      kind: 'skip',
      reason: 'not_finished',
    });
    // Even if a stale status string says exited, Running wins.
    expect(classifyOrphan({ ...base, running: true }, NOW, HOUR).kind).toBe('skip');
    expect(classifyOrphan({ ...base, status: 'removing' }, NOW, HOUR).kind).toBe('skip');
  });

  it('requires both the mergecrew- name prefix and the run label', () => {
    expect(classifyOrphan({ ...base, name: 'other' }, NOW, HOUR)).toEqual({ kind: 'skip', reason: 'not_sandbox' });
    expect(classifyOrphan({ ...base, labels: {} }, NOW, HOUR)).toEqual({ kind: 'skip', reason: 'not_sandbox' });
  });

  it('ages never-started (`created`) containers by their creation time', () => {
    const created = { ...base, status: 'created', finishedAt: null };
    expect(classifyOrphan(created, NOW, HOUR).kind).toBe('remove');
    expect(classifyOrphan({ ...created, createdAt: NOW - 60_000 }, NOW, HOUR)).toEqual({ kind: 'recent' });
  });

  it('falls back to Created when FinishedAt is unset, and keeps containers of unknown age', () => {
    expect(classifyOrphan({ ...base, finishedAt: null }, NOW, HOUR)).toEqual({ kind: 'remove', ageMs: 3 * HOUR });
    expect(classifyOrphan({ ...base, finishedAt: null, createdAt: null }, NOW, HOUR)).toEqual({
      kind: 'skip',
      reason: 'unknown_age',
    });
  });
});
