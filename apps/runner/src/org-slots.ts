/**
 * Per-org fairness for the supervisor's step slots.
 *
 * The supervisor runs `RUNNER_CONCURRENCY` steps at once for every org
 * together. Steps on bring-your-own runners spend most of their slot
 * waiting on the org's own agent, so without limits one org could fill
 * every slot and everyone else's steps would wait behind it. Two limits
 * apply to BYO steps, per supervisor process:
 *
 *   - `perOrg`: BYO steps one org may run at once
 *     (RUNNER_MAX_SLOTS_PER_ORG, default half the slots, at least 1);
 *   - `byoTotal`: BYO steps across all orgs (RUNNER_MAX_BYO_SLOTS,
 *     default all slots but one), so built-in steps always have a slot.
 *
 * Built-in steps only ever belong to trusted orgs (the orchestrator
 * checks trust on dispatch) and are not limited here.
 *
 * A step that doesn't fit goes back to the queue with a short delay (see
 * main.ts) and other orgs' steps run meanwhile.
 */

export interface OrgSlotLimits {
  perOrg: number;
  byoTotal: number;
}

function positiveInt(raw: string | undefined): number | undefined {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function orgSlotLimits(
  concurrency: number,
  env: NodeJS.ProcessEnv = process.env,
): OrgSlotLimits {
  const slots = Math.max(1, Math.floor(concurrency));
  return {
    perOrg: positiveInt(env.RUNNER_MAX_SLOTS_PER_ORG) ?? Math.max(1, Math.floor(slots / 2)),
    byoTotal: positiveInt(env.RUNNER_MAX_BYO_SLOTS) ?? Math.max(1, slots - 1),
  };
}

export class OrgSlots {
  private readonly byOrg = new Map<string, number>();
  private byo = 0;

  constructor(private readonly limits: OrgSlotLimits) {}

  /**
   * Takes a BYO slot for `organizationId`, or returns null when the org
   * or all BYO steps together are at their limit. Call the returned
   * function once when the step ends (extra calls are ignored).
   */
  tryAcquire(organizationId: string): (() => void) | null {
    const held = this.byOrg.get(organizationId) ?? 0;
    if (held >= this.limits.perOrg) return null;
    if (this.byo >= this.limits.byoTotal) return null;
    this.byOrg.set(organizationId, held + 1);
    this.byo++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.byOrg.get(organizationId) ?? 1) - 1;
      if (left <= 0) this.byOrg.delete(organizationId);
      else this.byOrg.set(organizationId, left);
      this.byo--;
    };
  }

  held(organizationId: string): number {
    return this.byOrg.get(organizationId) ?? 0;
  }
}
