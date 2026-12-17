/**
 * Run readiness as the API reports it (project detail `readiness`, and
 * GET /v1/orgs/:slug/readiness), and how the UI shows it. The sidebar
 * status, the Status tiles and "Run now" all go through here, so they
 * can't disagree. Kept free of React and the `@/` alias so it's
 * unit-tested.
 */

export type RunReadinessStatus = 'demo' | 'paused' | 'setup_incomplete' | 'active';

export type RunBlocker = {
  code: string;
  area: string;
  scope: 'org' | 'project';
  message: string;
};

export type RunReadiness = {
  runnable: boolean;
  status: RunReadinessStatus;
  paused: boolean;
  pausedScope: 'org' | 'project' | null;
  pausedReason: string | null;
  blockers: RunBlocker[];
};

/** Short label for a status: the sidebar dot and the Status tile value. */
export function readinessLabel(status: RunReadinessStatus): string {
  switch (status) {
    case 'demo':
      return 'demo · read-only';
    case 'paused':
      return 'paused';
    case 'setup_incomplete':
      return 'setup incomplete';
    default:
      return 'active';
  }
}

/** First letter upper-cased; blocker messages are sentence fragments. */
export function sentence(message: string): string {
  return message ? message[0]!.toUpperCase() + message.slice(1) : message;
}

/** Why "Run now" is disabled, as a sentence, or null when runs can start. */
export function runNowDisabledReason(readiness: RunReadiness | null | undefined): string | null {
  if (!readiness || readiness.runnable) return null;
  const first = readiness.blockers[0];
  return first ? `${sentence(first.message)}.` : 'Runs can’t start right now.';
}

/**
 * The project Status tile: value, note and tone. A project pause points at
 * the Resume control; an org pause at the org dashboard (only it can lift
 * it); missing setup names what's missing.
 */
export function projectStatusTile(
  readiness: RunReadiness | null | undefined,
  schedule: { enabled: boolean } | null | undefined,
): { value: string; note: string; tone: 'accent' | 'energy' | 'muted' } {
  if (!readiness) return { value: '—', note: 'Status unavailable', tone: 'muted' };
  switch (readiness.status) {
    case 'demo':
      return { value: 'Demo', note: 'Read-only — set up your own project to run', tone: 'muted' };
    case 'paused':
      return {
        value: 'Paused',
        note:
          readiness.pausedScope === 'org'
            ? 'Org-wide pause — lift it from the org dashboard'
            : 'Resume in actions above',
        tone: 'energy',
      };
    case 'setup_incomplete': {
      const n = readiness.blockers.length;
      const first = readiness.blockers[0];
      return {
        value: 'Setup incomplete',
        note: first
          ? `${sentence(first.message)}${n > 1 ? ` (+${n - 1} more)` : ''}`
          : 'Finish setup to run',
        tone: 'energy',
      };
    }
    default:
      return {
        value: 'Active',
        note: schedule && !schedule.enabled ? 'Schedule off — Run now only' : 'Schedule armed',
        tone: 'accent',
      };
  }
}

/** The org dashboard's Status tile. */
export function orgStatusTile(readiness: RunReadiness | null | undefined): {
  value: string;
  note?: string;
  tone: 'positive' | 'energy' | 'muted';
} {
  if (!readiness) return { value: '—', tone: 'muted' };
  if (readiness.status === 'paused')
    return { value: 'paused', note: 'No runs start on any project', tone: 'energy' };
  if (readiness.status === 'setup_incomplete') {
    const first = readiness.blockers[0];
    return {
      value: 'setup incomplete',
      note: first ? sentence(first.message) : undefined,
      tone: 'energy',
    };
  }
  return { value: 'active', tone: 'positive' };
}

/** Where to fix a blocker. */
export function blockerHref(code: string, orgSlug: string, projectSlug?: string): string | null {
  const org = `/orgs/${orgSlug}`;
  const project = projectSlug ? `${org}/projects/${projectSlug}` : null;
  switch (code) {
    case 'runs_paused_org':
      return org;
    // The runner profile page carries the self-hosted runner guide.
    case 'runner_profile_missing':
    case 'runner_not_trusted':
    case 'runner_profile_unsupported':
      return `${org}/settings/runner`;
    case 'runner_not_checked_in':
    case 'runner_offline':
      return `${org}/settings/runner-agents`;
    case 'llm_provider_missing':
    case 'llm_provider_unusable':
      return `${org}/settings#providers`;
    case 'llm_no_routable_model':
      return `${org}/settings#profiles`;
    case 'spend_limit_reached':
      return `${org}/settings#monthly-cap`;
    case 'repo_not_connected':
    case 'repo_disabled':
      return project && `${project}/settings#repository`;
    case 'dev_target_missing':
      return project && `${project}/settings#deploy-targets`;
    case 'lifecycle_missing':
      return project && `${project}/lifecycle`;
    default:
      return null;
  }
}
