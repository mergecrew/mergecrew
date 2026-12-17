import { describe, expect, it } from 'vitest';
import { describeCron, firstRunNotes } from '../src/lib/first-run';

const schedule = { cron: '0 8 * * 1-5', timezone: 'Europe/Lisbon', enabled: true };

describe('firstRunNotes', () => {
  it("states the project's cap, agents and schedule", () => {
    expect(
      firstRunNotes({
        demoMode: false,
        runCapUsd: 10,
        agentCount: 10,
        lifecycleName: 'roster',
        schedule,
      }),
    ).toEqual([
      "A run stops when it has spent $10, the per-run cap in the project's lifecycle.",
      'The lifecycle (roster) has 10 agents, and one run can call several of them in turn.',
      'The schedule is already on: runs also start weekdays at 08:00 (Europe/Lisbon). Change it under Project settings → Schedule.',
    ]);
  });

  it('uses the values it is given, not fixed numbers', () => {
    const notes = firstRunNotes({
      demoMode: false,
      runCapUsd: 2.5,
      agentCount: 3,
      schedule: { cron: '30 17 * * *', timezone: 'UTC', enabled: true },
    });
    expect(notes[0]).toContain('$2.50');
    expect(notes[1]).toBe(
      'The lifecycle has 3 agents, and one run can call several of them in turn.',
    );
    expect(notes[2]).toContain('every day at 17:30 (UTC)');
  });

  it('says so when there is no cap, one agent, or the schedule is off', () => {
    expect(
      firstRunNotes({
        demoMode: false,
        runCapUsd: null,
        agentCount: 1,
        schedule: { ...schedule, enabled: false },
      }),
    ).toEqual([
      "The project's lifecycle sets no per-run cap; the org's monthly spend limit still applies.",
      'The schedule is off, so runs start only when you start them.',
    ]);
  });

  it('in demo mode, says the run is canned instead of quoting a cap', () => {
    const notes = firstRunNotes({
      demoMode: true,
      runCapUsd: 10,
      agentCount: null,
      schedule: null,
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^Demo mode is on: .*opens no pull request\.$/);
  });
});

describe('describeCron', () => {
  it('reads the common shapes and quotes the rest', () => {
    expect(describeCron('0 8 * * 1-5')).toBe('weekdays at 08:00');
    expect(describeCron('5 9 * * *')).toBe('every day at 09:05');
    expect(describeCron('0 */2 * * *')).toBe('on the cron schedule “0 */2 * * *”');
    expect(describeCron('99 8 * * *')).toBe('on the cron schedule “99 8 * * *”');
  });
});
