import { describe, expect, it } from 'vitest';
import { OrgSlots, orgSlotLimits } from '../src/org-slots.js';
import { CancellationCoordinator, withStepDeadline } from '../src/cancellation.js';

describe('orgSlotLimits', () => {
  it('defaults to half the slots per org and all but one for BYO steps', () => {
    expect(orgSlotLimits(4, {})).toEqual({ perOrg: 2, byoTotal: 3 });
    expect(orgSlotLimits(1, {})).toEqual({ perOrg: 1, byoTotal: 1 });
  });

  it('reads the env overrides', () => {
    expect(orgSlotLimits(8, { RUNNER_MAX_SLOTS_PER_ORG: '1', RUNNER_MAX_BYO_SLOTS: '5' })).toEqual({
      perOrg: 1,
      byoTotal: 5,
    });
  });
});

describe('OrgSlots', () => {
  it('one org cannot take more than its share of BYO slots', () => {
    const slots = new OrgSlots({ perOrg: 2, byoTotal: 3 });
    expect(slots.tryAcquire('a')).not.toBeNull();
    expect(slots.tryAcquire('a')).not.toBeNull();
    expect(slots.tryAcquire('a')).toBeNull();
    // Another org still gets a slot.
    expect(slots.tryAcquire('b')).not.toBeNull();
  });

  it('caps BYO steps across orgs so built-in steps keep a slot', () => {
    const slots = new OrgSlots({ perOrg: 2, byoTotal: 3 });
    slots.tryAcquire('a');
    slots.tryAcquire('b');
    slots.tryAcquire('c');
    expect(slots.tryAcquire('d')).toBeNull();
  });

  it('releasing frees the slot, once', () => {
    const slots = new OrgSlots({ perOrg: 1, byoTotal: 2 });
    const release = slots.tryAcquire('a')!;
    expect(slots.tryAcquire('a')).toBeNull();
    release();
    release();
    expect(slots.held('a')).toBe(0);
    expect(slots.tryAcquire('a')).not.toBeNull();
    expect(slots.tryAcquire('b')).not.toBeNull();
    expect(slots.tryAcquire('c')).toBeNull();
  });
});

describe('withStepDeadline', () => {
  it('aborts a registered step after the budget', async () => {
    const base = new CancellationCoordinator();
    const c = withStepDeadline(base, 20);
    const ctl = new AbortController();
    const unregister = c.register('run-1', ctl);
    expect(base.inflightCount('run-1')).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(ctl.signal.aborted).toBe(true);
    expect(String((ctl.signal.reason as Error).message)).toMatch(
      /limit for bring-your-own runners/,
    );
    unregister();
    expect(base.inflightCount('run-1')).toBe(0);
  });

  it('does not abort a step that ended in time, and still forwards run cancels', async () => {
    const base = new CancellationCoordinator();
    const c = withStepDeadline(base, 30);
    const done = new AbortController();
    c.register('run-1', done)();
    await new Promise((r) => setTimeout(r, 50));
    expect(done.signal.aborted).toBe(false);

    const live = new AbortController();
    c.register('run-2', live);
    expect(base.cancelRun('run-2', 'user')).toBe(1);
    expect(live.signal.aborted).toBe(true);
  });
});
