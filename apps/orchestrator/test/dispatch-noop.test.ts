/**
 * The orchestrator.dispatch queue ships nothing. Promotion (Build release)
 * and rollback run in the API, which emit CHANGESET_PROMOTED and
 * CHANGESET_ROLLED_BACK themselves; a leftover `promote` / `rollback` job
 * must not emit a second event.
 */
import { describe, expect, it, vi } from 'vitest';
import { Orchestrator } from '../src/orchestrator.js';

describe('Orchestrator.handleDispatch', () => {
  it.each(['promote', 'rollback', 'group_promote'])('%s jobs only log', async (name) => {
    const emit = vi.fn(async () => ({}));
    const info = vi.fn();
    const self = { deps: { eventlog: { emit }, logger: { info } } };
    await Orchestrator.prototype.handleDispatch.call(self as any, name, {
      changesetId: 'cs-1',
      organizationId: 'org-1',
      userId: 'u-1',
    });
    expect(emit).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
  });
});
